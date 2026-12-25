# ADR-0089: Native Direct-Turn Streaming, Decoupled Acceptance Presentation, Worker Resume Memory & LLM Resilience

- **Status**: Accepted (2026-12-25)
- **Scope**: Protocol / LLM Gateway / Pricing / Orchestrator / Worker / Interaction / Web Copy / Evals / Testing
- **Amends**: ADR-0041 §7, ADR-0061 §2.1–2.3, ADR-0069 (multi-doc `surface_only` route), ADR-0085 §1

## Context

Real-world usage and independent runtime audits revealed six compounding core-loop failures that caused Ailora to feel unreliable ("working against the user"):

1. **Strict JSON envelope on direct chat turns**: Enforcing `MainTurnResponseSchema` (`{ action_claims, reply_text }`) via provider `response_format` broke streaming on reply-first JSON, triggered O(N²) partial JSON reparsing per token, caused expensive second-pass retries on ordinary prose, conflicted with tool calling on common OpenAI-compatible relays, and dropped assistant replies even after mutating tools had already written to SQLite.
2. **Retroactive failure of verified runs on presentation errors**: Over-broad vocabulary regexes in `FORBIDDEN_USER_FACING_RE` (banning ordinary technical/domain nouns like `worker`, `sandbox`, `沙箱`, `SQLite`, `acceptance`, `验收`) combined with `presentStructuredOutcome` mutating `action: 'deliver' -> 'degrade'` and `run-worker.ts` transitioning runs to `failed` caused already-verified deliverables to vanish from chat and skipped Goal workspace commits whenever the summary prose call failed or hit a false-positive regex.
3. **~20.8k fixed prompt & schema token tax per main turn**: Tool rules and contracts were duplicated 3–4× across `AILORA_SELF_KNOWLEDGE_CONTRACT`, embedded `AILORA_SELF_HANDBOOK`, `buildSelfManifestText`, and verbose Zod `.describe()` essays across the 16 main tools (plus 10.4k tokens injected into short acceptance presentation calls).
4. **Worker conversation memory wipe on resume**: `builtin-agent.ts` deleted `worker_conversation_v1` on restart, pause/resume, approval resume, and infra retries — discarding prior tool context and prompting the worker to redo work from scratch.
5. **Fragile LLM gateway resilience & `$0` unpriced budget bypass**: Defaults used 1 retry with linear non-jittered 150 ms backoff, omitted `modelId` from non-auth cooldown keys (poisoning sibling models on shared relay keys), lacked same-route retry in `streamText` open and retry/failover in `embed()`, collapsed all `ERR_LLM_*` errors into `model_unavailable` without server logging, and returned `$0` for unpriced non-local relay models (bypassing `run.max_cost_usd`).
6. **Brittle heuristic misfires**: Casual chat phrases (`先这样`, `等一下`) cancelled/paused background runs; legitimate multi-round read-only research killed workers after 3 rounds even when reading distinct files; `delegate_worker` skipped `artifact_kind` inference when `deliverables[]` omitted it, and 2+ homogeneous plain-text/markdown documents without `cross_artifact_consistency` unnecessarily escalated to 15-minute `independent_eval`.

## Decisions

### 1. Native Streaming Direct Turns with Runtime Action Receipts (Amends ADR-0041 §7, ADR-0061, ADR-0085 §1)
- `MainTurnRouter.handleUserTurn` stops passing `MainTurnResponseSchema` as `outputSchema` and removes `AILORA_DIRECT_TURN_RESPONSE_CONTRACT`.
- Direct turns stream native assistant text deltas directly through the single canonical projection boundary (`llm/projection.ts` + `interaction/reply-projection.ts`, zero `chat.delta.replace`).
- `ActionReceiptLedger` and `wrapToolsWithActionReceipts` remain mandatory for every mutating main-profile tool: receipts are runtime-generated, persisted to `action_receipts`, and returned in structured tool results so the model writes honest replies grounded in real runtime outcomes.
- When tools executed side effects or emitted cards/blocks, the runtime never discards the turn due to envelope parsing; if prose is empty and no cards/blocks were emitted, one bounded tool-less follow-up runs.

### 2. Decouple Verified Run Delivery from Presentation Errors (Amends ADR-0061 §2.2)
- `presentStructuredOutcome` and `runAcceptancePipeline` never retroactively downgrade an already-verified/completed run (`verified_pass` / `surface_only_unverified`), never wipe `handoff.status` / `acceptance_status` to `failed`, and never skip `commitGoalRunArtifacts` solely because the main presentation call failed.
- On presentation failure for a completed deliverable run, `run-worker.ts` transitions the run honestly to `completed` with its true `acceptanceStatus`, delivers the deterministic `board_preview`/`delivery_group` blocks (`text: ''`, `includeDeliverables: true`), and emits `needs_attention: 'presentation_unavailable'` for the missing prose summary.
- `FORBIDDEN_USER_FACING_RE` is narrowed strictly to unambiguous internal runtime identifiers, error codes, and internal paths (`ERR_*`, `run_`/`lib_`/`brd_` IDs, `tasks/`/`vault/`/`logs/` paths, `cred://`, `loop_guard`, `WorkerAdapter`, `Outbox`, `Prompt Cache`, snake_case tool identifiers) — ordinary domain/technical nouns (`worker`, `sandbox`, `沙箱`, `SQLite`, `acceptance`, `验收`, etc.) are allowed.
- Acceptance presentation uses a compact dedicated voice prompt (~350 tokens) instead of injecting the full main-turn contract.

### 3. Main-Turn Fixed Prompt & Schema Tax <= 5,000 Tokens
- Deduplicate main-turn contract prose so tool rules live once in `TOOL_REGISTRY` / tool schemas, stop embedding `AILORA_SELF_HANDBOOK` inside `AILORA_SELF_KNOWLEDGE_CONTRACT`, trim repeated `.describe()` essays in protocol schemas (`delegate_worker`, `present_media`), and keep `AILORA_WORKING_CHARTER` verbatim plus `"Acceptance criteria are internal checks"` intact.

### 4. Durable Worker Conversation Preservation & Tuple-Aware Stagnation Guard
- `builtin-agent.ts` preserves and reloads `worker_conversation_v1` across restart, pause/resume, approval resume, and infra retry (sanitizing orphan tool calls with `completeMissingToolResults`, compacting before the 900 KB cap, injecting `<approval_note>` or concise `<resume_note>`, and merging trailing user turns).
- The read-only stagnation guard distinguishes repeated `(toolName, args)` tuples (`duplicateStagnantRounds >= 3`) from genuine multi-round discovery of new distinct files/queries/URLs (`discoveryOnlyRounds >= 8`).

### 5. LLM Resilience, Per-Model Cooldowns, Honest Error Codes & Unpriced Budget Guard
- `ModelGateway` defaults to `maxAttemptsPerRoute = 3` with jittered exponential backoff, splits credential-level cooldowns (`auth`/`billing`) from model-route cooldowns (`provider:baseUrl:modelId:credentialHandle`), adds same-route retry on `streamText` open(), and adds cooldown filtering + failover + transient retry to `embed()`.
- `TurnErrorCodeSchema` adds user-safe differentiated error codes (`model_auth_failed`, `model_rate_limited`, `model_timeout`, `model_unconfigured`, `model_context_overflow`) with localized ZH/EN copy, and `MainTurnRouter` logs secret-free failure details via structured logger.
- `estimateCostUsd` applies a conservative fallback rate (`$3 / $15` per 1M input/output tokens, `$0.75` cached read) when `estimateCatalogCostUsd` returns `status: 'unknown'` on non-local routes (truly free/local routes and `allowPrivateHost: true` remain `$0`), ensuring unpriced/relay models cannot bypass `run.max_cost_usd`.

### 6. Conversational Control & Multi-Document Surface Route Alignment (Amends ADR-0069)
- Remove ambiguous chat phrases (`先这样`, `等一下`) from conversational stop/pause regexes so casual remarks never cancel or pause background runs.
- `delegate_worker` infers canonical `artifact_kind` from `deliverables[].path_hint` / `deliverables[].kind` when omitted.
- `deriveRouteDecision` routes homogeneous multi-document sets whose kinds are all in `SURFACE_ONLY_ARTIFACT_KINDS` (`markdown_document`, `plain_text_document`, `json_data`, `csv_data`) to `surface_only` (`R-SURFACE-01`) when `!flagsComplex && acceptanceText.length === 0 && rawCriteria.length === 0` (setting `cross_artifact_consistency: true` or adding criteria still escalates to `independent_eval`).

### 7. SPA Host CSP & `srcdoc` Micro-Card Inheritance (`apps/server/src/interaction/app.ts`)
- Under W3C CSP3 §7.4, `<iframe sandbox="allow-scripts" srcdoc="...">` micro-card previews inherit the parent SPA document's CSP intersected with their own `MICRO_CARD_CSP` meta tag (`script-src 'unsafe-inline'`). Setting `script-src 'self'` without `'unsafe-inline'` on `index.html` caused Chromium to intersect `'self'` with `'unsafe-inline'` to the empty set and block all micro-card inline scripts.
- `mainAppCsp` on the SPA shell therefore sets `script-src 'self' 'unsafe-inline'` while continuing to forbid `'unsafe-eval'`, external script origins, `object-src`, base-URI hijacking, and framing (`frame-ancestors 'none'`).
- **Isolation & residual trade-off**: All untrusted file routes (`/api/fs/raw`, `/api/library/:id/raw`, `/api/workspace/file`) keep strict `sandbox; default-src 'none'; script-src 'none'; Content-Disposition: attachment`, and `app_bundle` previews keep strict `script-src 'self' 'wasm-unsafe-eval'`. Host SPA XSS defense relies on React's default escaping and sanitized Markdown (zero `dangerouslySetInnerHTML` sinks); migrating micro-cards off `srcdoc` to a dedicated sandboxed preview endpoint in Phase 2 will allow restoring strict nonce/hash `script-src 'self'` on the SPA shell.

## Consequences
- Direct chat streams smoothly on every provider/relay with ~75% lower fixed token overhead per turn and zero silent reply loss after tool mutations.
- Verified deliverables always reach the user and Goals commit cleanly even if a summary prose call fails.
- Workers retain working memory across pauses, approvals, and restarts, and research tasks are not prematurely killed after 3 read rounds.
- Relay/unpriced models respect hard USD budgets and fail over cleanly across sibling models sharing a key.
