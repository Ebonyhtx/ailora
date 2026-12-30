# ADR-0116: Agent Context Governance, 4-Protocol Prompt Caching, Streaming Circuit Breakers & Acceptance Overhaul

- **Status**: Accepted (2026-12-30)
- **Domains**: Protocol / LLM / Model Option Map / Steward / Worker / Evaluator / Orchestrator / Watch / Interaction / Web UI / Testing / Evals
- **Amends**: ADR-0041 / ADR-0051 / ADR-0069 / ADR-0070 / ADR-0073 / ADR-0075 / ADR-0083 / ADR-0087 / ADR-0113 / ADR-0115

## 1. Context & Problem Statement

End-to-end production telemetry and full-chain runtime audits across Ailora's agent loop exposed three coupled structural bottlenecks:

1. **Protocol drift, schema bloat & context-assembly bugs**:
   - `DelegateWorkerInputSchema` exposed an untyped `check_criteria: z.array(z.unknown())` and untyped `artifact_kind`/`artifact_kinds` (with a misleading `'markdown_document'` description), causing frequent fail-closed `R-EVAL-FC-01` routing (`incomplete_manifest` / `unknown_artifact_kind`) and failing to distinguish multi-file source code (`source_code`) from plain text documents. `steer_worker.verification_brief` accepted untyped `z.record(z.unknown())`.
   - `finish.publish_boards[].app_icon` embedded the entire 192-literal `APP_ICON_GLYPHS` enum directly inside every worker tool schema even on non-app runs, inflating baseline prompt tokens alongside duplicated app delivery instructions and empty-state `<resume_context>` / `<workspace_repo_map>` sections.
   - `MICRO_CARD_BRIDGE_BOOTSTRAP` kept `window.ailoraBoard.storage` in an ephemeral in-memory object that cleared on `reload()`, causing compliant micro-apps to fail verification reload checks.
   - Main-thread async `0.60` soft compaction and sync `0.75` compaction lacked per-thread serialization (risking `UNIQUE(thread_id, seq)` collisions) and did not align split cutoffs to `role === 'user'` boundaries; Worker/Verifier compaction used fixed character thresholds instead of model `contextWindow` budgets and inserted adjacent `[user, user]` messages; the Worker resume path omitted `defangUntrustedMarkup` on `<existing_app_html>`.
   - Active background runs had no live streaming activity telemetry: `WatchObserver` fired persistent false-positive `liveness` findings during legitimate long single-step generations and never transitioned resolved findings back to `resolved`.
2. **Broken reasoning replay, 4-protocol KV-cache busting & over-aggressive stream cutoffs**:
   - `reasoning-replay.ts` blanked `reasoning_content` to `""` on every `openai_chat` assistant message, erasing active-turn reasoning between consecutive tool calls and forcing models to re-think entire tasks from scratch.
   - Four prefix mutators repeatedly invalidated prompt KV caches: `prepareStep` rewrote just-executed file-write tool inputs on the very next step; Worker cross-round continuation injected synthetic `role: 'user'` turns; Verifier deleted carried assistant `text` between rounds; and Main-turn assembly mutated `user_N` across turns while repeating core memory across `USER.md`, `MEMORY.md`, and `thread_pinned_facts`.
   - Anthropic prompt caching missed incremental breakpoints, lacked Claude 4.6–5 `adaptive` + `effort` support, and double-added `thinkingBudget` to `max_tokens`; Google routes hardcoded `promptCaching: false`, lost `ailoraReasoningSource` when merging empty `providerMetadata`, and sent `thinkingBudget: 0` instead of `thinkingLevel`; `reasoningParamMap` was active only on `openai_chat`; `sidecar` and `inspect_image` leaked into high-reasoning scenarios.
   - ADR-0087's `360 s / 8 MiB` runaway-stream cutoffs could abort legitimate deep reasoning or large code writes, while `consumeStream()` discarded mid-stream step usage and real per-step latency.
3. **Verification funnel & human-gate miscalibration**:
   - Zero-artifact read-only research runs (`deliverable_count <= 0`) carrying human-readable `acceptance_criteria` fell into `R-EVAL-FC-01` and launched an offline Clean-Room Evaluator with zero artifacts.
   - `reconcileRoute` refused to promote `R-EVAL-FC-01` to Layer-1 `R-SURFACE-01` even when host-verified actual artifacts and Chromium smoke receipts satisfied Layer-1 criteria, and escalated permanently to `deep` after a single Layer-0 repair.
   - Standalone aesthetic/style `human_judgment_criteria` on pure local reversible deliverables triggered blocking `human_checkpoint_required` gates, and `preapprovedExternal` only recognized email sends with zero local artifacts.

## 2. Decision

### 2.1 Pillar 1 — Protocol & Schema Tightening, Context Hygiene & Read-Only Live Activity

1. **`source_code` artifact kind & deterministic metadata inference**:
   - Add `'source_code'` to `KNOWN_EXTRA_ARTIFACT_KINDS` (`ARTIFACT_KIND_FAMILY['source_code'] = null`), and export `KnownArtifactKindSchema = z.enum(KNOWN_ARTIFACT_KINDS)` and `KnownArtifactKind`.
   - Update `inferArtifactKindFromMetadata` to infer `'source_code'` from common programming/config/schema extensions and code MIME types **before** the generic `text/` / `.txt` fallback, while leaving `.txt`, `.md`, `.html`, `.json`, `.csv`, `.patch`, and `.diff` intact.
2. **Retire LLM-facing `check_criteria` & tighten delegation/steering schemas**:
   - Remove `check_criteria` from `DelegateWorkerInputSchema` (Layer-0 deterministic checks are derived host-side from actual artifacts). Retain `check_criteria` on `VerificationBriefSchema` solely for read-only compatibility with historical persisted database rows.
   - Strongly type `DelegateDeliverableSchema.artifact_kind`, `DelegateWorkerInputSchema.artifact_kind`, and `DelegateWorkerInputSchema.artifact_kinds` using `KnownArtifactKindSchema` (removing the misleading `'markdown_document'` description).
   - Add optional non-blocking `style_notes: z.array(z.string().min(1).max(500)).max(12).optional()` to `DelegateWorkerInputSchema`, `VerificationBriefSchema`, `RouteBriefInput`, and `buildVerificationBrief`.
   - Strongly type `TOOL_REGISTRY.steer_worker.inputSchema.verification_brief` via compact `SteerVerificationBriefSchema.optional()` (strict subset of `VerificationBriefSchema` omitting retired `check_criteria` and delegation-time checkpoint/flag structures so main tool schemas stay within the ADR-0089 `<= 5,000` token budget).
3. **Compact tool-layer app icon schema**:
   - Keep persisted `AppIconSpecSchema` strict (`z.enum(APP_ICON_GLYPHS)`).
   - Add `ToolAppIconSpecSchema` (`glyph: z.string().min(1).max(48)`, `tone` default `'ochre'`, `finish` default `'paper'`, optional `asset_id`) for `finish.publish_boards[].app_icon` and export `normalizeAppIconSpec()` (normalizing case/separators -> exact match -> token/prefix match -> `'spark'` fallback) so worker tool schemas stay compact while persisted manifests remain strictly validated.
4. **Transient read-only `run.activity` frame & honest liveness**:
   - Add `RunActivityPhaseSchema` (`'thinking' | 'writing_tool' | 'executing_tool' | 'verifying'`), `LlmStreamActivityEvent`, strict `RunLiveActivitySchema` (`run_id`, `thread_id`, `phase`, optional `step_index`, optional `tool_name`, `streamed_bytes`, `elapsed_ms`, `updated_at`), transient `WsServerFrameSchema` variant `{ kind: 'run.activity', activity: RunLiveActivitySchema }`, and optional `live_activity` on `GET /api/runs/:id`.
   - Preserve the Sole Presentation Exit invariant: `run.activity` and `live_activity` are strictly in-memory, zero-SQLite-write, read-only chrome telemetry carrying zero subagent prose, drafts, or thinking text.
   - Wire `WatchObserver` to active stream timestamps (`getLastLiveActivityMs`) and automatically mark recovered or finished `liveness` findings `resolved`.
5. **Context-assembly correctness & verification parity**:
   - Persist `window.ailoraBoard.storage` inside `MICRO_CARD_BRIDGE_BOOTSTRAP` using an isolated verification `localStorage` namespace key so `reload()` preserves state identically to the live micro-card bridge (and document this in `formatAppDeliveryContractForWorker`).
   - Serialize `ThreadCompactor` per `threadId` across async `0.60` and sync `0.75` compaction, track `workspaceSnapshotTokens` separately, and align compaction split points strictly to `role === 'user'` boundaries.
   - Scale Worker/Verifier compaction thresholds to model `contextWindow` without introducing adjacent `[user, user]` turns; unify `defangUntrustedMarkup` + `trust="untrusted"` for Worker resume `<existing_app_html>`; eliminate duplicated memory/skill/empty-workspace injections.

### 2.2 Pillar 2 — Reasoning Replay, 4-Protocol KV Prompt Caching & Streaming Circuit Breakers

1. **Active-turn `openai_chat` reasoning replay**:
   - Compute `lastUserIndex` over the prompt message list. For same-origin non-rejected assistant messages with `index > lastUserIndex` (the active multi-step tool chain), preserve `type: 'reasoning'` intact so `reasoning_content` replays cleanly across consecutive tool calls. Strip `reasoning_content` only for completed prior user turns (`index < lastUserIndex`) or cross-model fallback.
2. **4-protocol prompt caching, reasoning parameter mapping & output budgets**:
   - **Anthropic**: Enable top-level automatic caching (`cacheControl: { type: 'ephemeral' }`) plus token-estimated (`>= 1024` tokens) explicit `immutablePrefix` breakpoints; support Claude 4.6–5 `adaptive` thinking with `effort`; eliminate double `thinkingBudget` addition in `output-budget.ts`.
   - **Google**: Enable `promptCaching: true`, merge `providerMetadata` non-destructively so `ailoraReasoningSource` and `thoughtSignature` survive across steps, and emit `thinkingLevel` for Gemini 3/4.
   - **Unified mapping & budgets**: Activate `reasoningParamMap` across all four protocols; set `store: false` consistently on `openai_responses` and preserve `gpt-6` `max`; calibrate default output caps by role/scenario and decouple `quick` from `steward` so `sidecar` and `inspect_image` run on economical reasoning settings.
3. **Append-only hot-path & cache observability**:
   - Keep `prepareStep` append-only during hot multi-step execution (no post-hoc mutation of just-executed `write`/`edit` arguments); increase Worker `maxSteps` to `12` without synthetic mid-chain `role: 'user'` messages or in-place `messages[last]` concatenation; remove Verifier cross-round assistant `text` stripping; keep Main-turn `user_0..N-1` prefixes immutable, move `goalWorkspaceSection` out of the shared Worker system prompt, scope `:email` cache keys, pass canonical sorted `toolOrder`, persist `unfitFieldsByRoute` in `system_meta` under `SYSTEM_META_KEYS.llmUnfitFields = 'llm_unfit_fields_v1'`, and wire `prefixSha256` / `cache_break_reason` across Main, Worker, and Verifier.
4. **Streaming OOM ceilings, split pre/post-first-chunk idle timeouts, `fullStream` step accounting, mid-stream fault tolerance & zero-regex repetition breaker (amends ADR-0087)**:
   - Revert transport-level `streamMaxDurationMs` and `streamMaxBytes` defaults from `360 s / 8 MiB` to OOM safety ceilings (`1,200,000 ms (20 m)` and `64 MiB`), retaining the `300,000 ms` pre-first-chunk idle wait (`DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS` / `AILORA_LLM_STREAM_IDLE_TIMEOUT_MS`) while tightening post-first-chunk per-chunk stall detection to `120,000 ms` (`DEFAULT_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS` / `AILORA_LLM_STREAM_CHUNK_IDLE_TIMEOUT_MS` / optional `streamChunkIdleTimeoutMs`, falling back to explicit `streamIdleTimeoutMs` for backward compatibility).
   - Consume `streamHandle.fullStream` frame by frame in `ModelGateway`: persist per-step `model_usage` with accurate token counts and step latency immediately on `'finish-step'` and emit throttled `LlmStreamActivityEvent` callbacks.
   - Snapshot completed step `response.messages` on `onStepFinish` in `ModelGateway.generateText` (never including partial residue from an unfinished step or any step whose tool already started executing) and attach `details.partial_response_messages` on retryable mid-stream errors while forcing `retryable: false` on runaway-stream breakers and quota errors. In `BuiltinGeneralWorkerAdapter`, clear stale `live_activity` via `onClearLiveActivity`, persist normalized `partial_response_messages` into `worker_conversation_v1`, and perform bounded outer round-level auto-resume (`MAX_TRANSIENT_ROUND_RECOVERIES = 2`, abort-linked `[2_000, 5_000]` ms backoff) strictly for transient retryable errors without duplicating completed tools or retrying runaway/degenerate/quota/aborted/interrupted runs. Fresh empty worker runs append the minimal `EMPTY_WORKSPACE_FACT` (`Workspace directory is currently empty.`) while keeping `formatRepoMapPrompt(empty)` returning `''`.
   - Add a channel-isolated, zero-regex degenerate repetition loop detector (tail periodicity OR 64-character shingle uniqueness `< 0.22`, confirmed by `zlib.deflateRawSync` compression ratio `< 0.10` to prevent false positives on structured HTML/CSS/SVG/tables). Triggering the detector aborts the degenerate stream immediately with non-retryable `ERR_LLM_DEGENERATE_STREAM` (HTTP `502`).

### 2.3 Pillar 3 — Three-Layer Verification Funnel & Human-Gate Orthogonality

1. **Zero-artifact routing (`R-NONE-01`)**:
   - When `deliverable_count <= 0`, `acceptance_criteria` alone never triggers `R-EVAL-FC-01`. Zero-artifact runs route to `R-NONE-01` (`no_deliverable_no_external_commitment`) unless `artifact_kinds`, `check_criteria`, a genuine blocking human gate, an unapproved external commitment, or explicit `verify_depth: 'deep'` is present.
2. **Host-verified `R-EVAL-FC-01` -> Layer-1 promotion & calibrated repair/evaluator policy**:
   - `reconcileRoute` may promote `R-EVAL-01` / `R-EVAL-FC-01` to Layer-1 `R-SURFACE-01` when host-verified actual artifacts satisfy Layer-1 criteria (single-file `static_html` with a valid host Chromium smoke receipt — blocked only by `verify_depth: 'deep'`, `is_app_bundle`, `cross_artifact_consistency`, or `external_fact_check`, never by `dynamic_content`/`interactive_semantics`/`user_intent_alignment` — or single/homogeneous `surface_only` documents without `deep`, complex flags, or unapproved external commitments).
   - Vanilla single-file HTML micro-apps are authored directly in `apps/<deliverable_key>/index.html`, verified once via `browser(action="smoke_test_html")`, and finished immediately without scaffolding unnecessary multi-file build/test harnesses or publishing unrequested verification `.md` reports to Collection (`write.publish_to_collection` is reserved for user-requested Collection documents).
   - A first Layer-0 syntax repair that subsequently passes host smoke verification may stay on Layer-1; escalation to `deep` triggers at `>= 2` repair attempts or Layer-2 semantic defects.
   - Decouple `light`/`standard` Clean-Room Evaluator runs from `creation`/`deep` tiers, raise preview capacity to `128 KiB` with range refs for oversized files, default `artifact_read` to `24 KiB`, set `maxSteps: 6`, and prefer `criterion_id` matching in `submit_verdict`.
3. **Orthogonal blocking human gates vs. non-blocking style guidance**:
   - Non-blocking aesthetic/style guidance (`style_notes` or standalone `human_judgment_criteria` on pure local reversible deliverables) never sets `human_checkpoint_required = true`.
   - Blocking human delivery gates activate only on explicit required `human_checkpoints`, `HUMAN_ONLY_ARTIFACT_KINDS`, spend payloads, or unapproved `external_commitment`. `'declared_human_criteria'` is recorded only as a companion reason when one of those genuine blocking gates is already active.
   - Generalize `preapprovedExternal` across all `ApprovalGate` / scoped-grant external actions, decoupled from whether local summary artifacts were also produced.

## 3. Consequences

- **Positive**: Restores multi-step active-turn reasoning continuity, eliminates silent prompt-cache invalidation across all four LLM protocols, replaces coarse duration/byte stream kills with exact repetition-loop termination and immediate per-step cost accounting, eliminates false `R-EVAL-FC-01` / offline-evaluator / local-aesthetic human-gate stalls, and exposes honest real-time run progress without violating the Sole Presentation Exit boundary.
- **Compatibility**: Historical `VerificationBrief` rows with `check_criteria`, legacy `worker_profile` enum values, and existing `AppIconSpecSchema` board manifests remain fully readable with zero SQLite schema migrations.
