# ADR-0118: Frontend React Query State Unification, Core Monolith Decomposition Ceilings & Dead CSS Cleanup Guardrails

- **Status**: Accepted (2026-12-30)
- **Domains**: Web UI / Hooks / LLM / Worker / Interaction / Testing / Docs
- **Amends**: ADR-0094 / ADR-0114

## 1. Context & Problem Statement

Following the frontend de-storm (ADR-0114) and earlier modularization pass (ADR-0094), three structural maintenance bottlenecks remain across the Web client and server runtime:

1. **Fragmented frontend server-state and async detail-dialog races**: Although `@tanstack/react-query` (`QueryClientProvider` + `createAiloraQueryClient`) is mounted at the root of `apps/web/src/App.tsx`, server-backed detail dialogs (`FootprintDetailDialog`, `CommitmentDetailDialog`, `RequestDetailDialog`) and WebSocket refresh paths still rely on hand-rolled `useRef` sequence counters, ad-hoc `setTimeout` debounce/polling timers, and manual open/close resurrection guards. This spreads cancellation, staleness, and cache-coherency invariants across imperative closures.
2. **Oversized multi-concern core files**: Five central modules have grown into 3,300–6,400 line monoliths (`apps/web/src/App.tsx` at 6,396 lines, `apps/web/src/components/CollectionWorkspace.tsx` at 4,882 lines, `apps/server/src/llm/gateway.ts` at 3,699 lines, `apps/server/src/worker/builtin-agent.ts` at 3,391 lines, and `apps/server/src/interaction/tools.ts` at 4,685 lines), inflating review surface, merge conflict frequency, and cognitive load without justified coupling.
3. **Accumulated dead CSS vs. strict visual/contract invariants**: Pruning unused rules across `apps/web/src/styles/desk*.css` is needed to keep stylesheets lean, but naive deletion risks breaking DTCG token coverage, UI primitive checks, static CSS regression assertions, view-transition animations, or pointer-events isolation.

## 2. Decision

### 2.1 Charter 1 — Unified `@tanstack/react-query` Server State, Detail-Dialog Fetching & WebSocket Cache Sync

All frontend server state, async detail-dialog data fetching, and WebSocket-driven cache synchronization in `apps/web` are unified under `@tanstack/react-query`:

1. **`QueryClient` defaults (`createAiloraQueryClient`)**:
   - Configure `defaultOptions.queries` with `retry: false` (deterministic fail-fast failure surfaces in production and unit tests) and `refetchOnWindowFocus: false` alongside an explicit `staleTime`.
2. **Async detail-dialog fetching (`FootprintDetailDialog`, `CommitmentDetailDialog`, `RequestDetailDialog`)**:
   - Gate every detail query declaratively with `enabled` (active only when authenticated/paired and the specific dialog entity ID is open).
   - Forward TanStack Query's `signal` (`AbortSignal`) into `ailoraApi` / `fetch` calls so superseded or closed requests abort promptly on the wire.
   - Execute `queryClient.cancelQueries` and `queryClient.removeQueries` (or scoped entity reset) on dialog close, entity/thread switch, unpair, or Day-0 reset so in-flight responses can never resurrect a closed dialog or overwrite a newly selected entity.
   - Enable conditional `refetchInterval` **only** while the currently viewed run is in an active (non-terminal) state; disable polling immediately once the run reaches a terminal status or the dialog closes.
3. **WebSocket incremental cache invalidation**:
   - Key server entities and collections under deterministic hierarchical query keys (e.g., threads, runs, run detail, routines/commitments, requests/cards, mailbox, browser, collection).
   - Route incoming WebSocket domain events through targeted entity-keyed `queryClient.invalidateQueries` (for authoritative refetch of affected slices) and `queryClient.setQueryData` (for safe incremental/live-activity patch updates), retiring ad-hoc refresh timer maps.
4. **Hard state-machine prohibition & orthogonal boundaries**:
   - **Forbidden**: Introducing new hand-rolled `useRef + setTimeout` async modal state machines (manual sequence counters, polling timer refs, or resurrection guards) for server-backed dialogs or entity synchronization.
   - **Preserved orthogonal layers**: `zustand` remains the dedicated isolated store for high-frequency 20–60 Hz streaming text/activity deltas (ADR-0114), and imperative refs remain valid strictly for non-server UI mechanics (focus, scroll position, `ComposerHandle`, or transient visual timers).

### 2.2 Charter 2 — Core Module Responsibility Boundaries & Single-File Size Ceilings

The five core monoliths are decomposed into cohesive, single-responsibility modules under strict normative line-count ceilings:

| Module | Baseline Lines | Hard Ceiling | Retained Facade Responsibility | Extracted Sibling/Sub-Module Responsibilities |
| :--- | :---: | :---: | :--- | :--- |
| `apps/web/src/App.tsx` | 6,396 | `<= 1,500` | Root `QueryClientProvider` + `createAiloraQueryClient`, auth/pairing shell, top-level view composition, and hook/dialog assembly | Query/bootstrap hydration, WS incremental cache sync, Footprint/Commitment/Request/Browser detail query & mutation hooks, thread/composer/action hooks, and pure helpers under `apps/web/src/{hooks,lib,components}/` |
| `apps/web/src/components/CollectionWorkspace.tsx` | 4,882 | `<= 800` | Top-level Collection workspace layout, filter/selection orchestration, and public exports (`CollectionWorkspace`, `CollectionWorkspaceProps`, `isRevisionHistoryEligibleItem`, `resetCollectionPreviewCaches`) | Preview cache & Office/media format helpers, immersive app stage & rename controls, document/HTML viewers & editors, gallery cards, bulk selection, and trash/history subviews under `apps/web/src/components/collection/` |
| `apps/server/src/llm/gateway.ts` | 3,699 | `<= 900` | `ModelGateway` facade, candidate route resolution/failover coordination, and public type/class exports | Stream consumption & runaway/degenerate-loop circuit breakers, per-step `model_usage` ledger persistence, provider protocol invocation & error classification, prompt preparation, and cooldown/retry helpers under `apps/server/src/llm/` |
| `apps/server/src/worker/builtin-agent.ts` | 3,391 | `<= 900` | `BuiltinGeneralWorkerAdapter` round-loop orchestration and public exports (`buildBuiltinWorkerSystemPrefix`, `WorkerStreamProgressOptions`, adapter exports) | Role/system prompt & `<brief_revision>` assembly, `worker_conversation_v1` persistence/compaction & bounded transient round-recovery helpers, step/activity accounting, and handoff/deliverable finalization under `apps/server/src/worker/` |
| `apps/server/src/interaction/tools.ts` | 4,685 | `<= 500` | `createInteractionAgentTools` registry assembly and public exports (`DeferredTurnCard`, `RunControlResult`, `RunControlFn`, `InteractionToolsContext`, etc.) | Cohesive domain tool factories (worker delegation/control, commitments/watch, memory/self-settings, library/media presentation, setup cards/plugins/email/browser) under `apps/server/src/interaction/tools/` |

**Non-negotiable structural invariants** across all five decompositions:

- **100% public re-export preservation**: Every symbol previously exported by the five canonical entry modules remains exported with identical signatures and runtime semantics.
- **Zero circular dependencies**: Extracted modules form a strict DAG with zero import cycles.
- **Zero new top-level npm dependencies**: Decomposition uses only existing locked workspace dependencies (`docs/core/04-tech-stack.md`).
- **Zero boundary drift**: All 19 element boundaries in `scripts/boundary-matrix.mjs` remain unchanged; every extracted file stays strictly inside its owning element directory and passes `node scripts/check-boundaries.mjs` and ESLint boundaries rules.
- **Zero contract, schema, UI, or prompt-budget drift**: Wire protocols (`packages/protocol`), SQLite schemas (zero migrations), rendered UI appearance/behavior, and the ADR-0089 main-turn token budget (`sysTok + toolsTok <= 5,000`) remain strictly unchanged.

### 2.3 Dead CSS Cleanup Guardrails

Any dead CSS pruning across `apps/web/src/styles/desk*.css` must preserve five explicit verification contracts:

1. **Design-token coverage `>= 98%`**: `node scripts/check-design-tokens.mjs` must continue passing with spacing/token coverage `>= 98%`, canonical media breakpoints, tokenized radius/shadow/type scales, and all required DTCG tokens consumed.
2. **UI primitive checks**: `node scripts/check-ui-primitives.mjs` must continue passing (zero disallowed hand-drawn `<svg>` UI icons, circular `999px` bookmark ribbon active indicator, calm monochrome native icon tiles).
3. **Static CSS test contracts**: Retain every selector and declaration asserted by static stylesheet tests (including immersive stage, visual polish, provider logo, and usage chart suites) and dynamic `data-*` state hooks.
4. **Scoped view-transition handling**: Preserve scoped `::view-transition-group(root)` / `::view-transition-old(root)` / `::view-transition-new(root)` overrides (`animation: none;` in `desk-system.css` and reduced-motion rules in `desk-controls.css`).
5. **Pointer-events isolation**: Preserve all `pointer-events: none` / `pointer-events: none !important` isolation rules on non-interactive chrome, decorative overlays, tooltips, `.bookmark-ribbon-shell`, and hidden immersive app-stage shells so hidden or overlay layers never intercept user input.

## 3. Consequences

- **Positive**: Consolidates async dialog fetching, abort cancellation, conditional run polling, and WebSocket cache invalidation onto one deterministic TanStack Query lifecycle; reduces the five largest core files by 75–89% into focused, independently testable modules; protects stylesheet hygiene against silent token, transition, or hit-target regressions.
- **Compatibility**: Pure architectural refactoring and frontend state unification — zero SQLite migrations, zero wire-protocol or public-export breaks, zero new npm dependencies, and zero visual regressions.
