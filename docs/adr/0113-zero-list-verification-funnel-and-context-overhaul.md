# ADR-0113: Zero-List 3-Layer Verification Funnel, Patch-Debt Removal & Context/KV-Cache/Memory Overhaul

- **Status**: Accepted (2026-12-29)
- **Deciders**: Ailora Core Engineering
- **Area**: Protocol / LLM / Steward / Worker / Evaluator / Orchestrator / Interaction / Testing

## Context

Full-stack auditing of Ailora (`6768f5f`) identified severe orchestration overhead, residual keyword/regex patch debt violating `AGENTS.md §2`, and structural KV-cache / memory defects:

1. **Excessive Verification Tax**:
   - Writing any single `acceptance_criteria` string on a document/summary kicked the run out of `surface_only` into a full Clean-Room Evaluator (`packages/protocol/src/verification.ts`).
   - Every single-file `static_html` micro-app (e.g. a 100-line calculator) was routed to the `deep` evaluator tier (900s / 50 rounds) and ran Chromium smoke testing twice (once in Worker, once in Verifier).
   - Pre-approved external actions (e.g. `send_email` already approved via `ApprovalGate` prior to execution) still triggered `R-EVAL-EXT-01` + a redundant post-send human confirmation gate with 0 deliverables.
   - Every ordinary chat turn blocked up to 1.2s on synchronous `Promise.race` runtime probes (`main-turn-router.ts`).
2. **Residual Regex & Closed-List Patch Debt**:
   - `verdict.ts` used 12+ long bilingual regexes + `.replace(/\bcommand\s+palette\b/g, ' ')` to guess evidence families from prose.
   - `builtin-agent.ts` relied on a 12-word Chinese noun list `BOARD_DOMAIN_NOUNS` to match existing boards.
   - Four divergent regex task-kind classifiers existed across `tool-helpers.ts`, `builtin-agent.ts`, `delivery-tools.ts`, and `main-turn-router.ts`.
   - `tool-helpers.ts` silently rewrote model criteria with hardcoded Chinese `'篇幅适中'`.
   - `claims.ts` and `housekeeping.ts` hardcoded historical calculator test complaints (`按等号.*|你怎么没反应.*`).
   - `main-turn-router.ts` and `acceptance-presentation.ts` relied on brittle Chinese pause/stop and deliverable-claim regexes.
3. **KV-Cache Busting, Memory Duplication & Prompt Hygiene**:
   - `main-turn-router.ts` concatenated `immutablePrefix` and volatile `semiStaticAnchor` into one Anthropic system block, busting the entire prompt cache on any claim/snapshot change; `context-masking.ts` shifted masking boundaries every turn; `episodes.ts` sliced a hard `LIMIT 60` sliding window; `gateway.ts` `prefixSha256` telemetry was never populated; Worker `cacheKey` sharded by `runId`.
   - `USER.md`, `MEMORY.md`, `<pinned_facts>`, and `<recalled_claims>` injected identical claims up to 4×; `reconcileUserEdit()` compared `[YYYY-MM-DD]`-prefixed lines against raw claim text, duplicating claims and freezing projection; `0.7 * vecSim` in `claims.ts` was dead zero-caller code without conflict superseding.
   - `appMode` Worker prompts repeated instructions 4× (~3.7K tokens) and contradicted `board-html.ts` on `data:` URLs; four untrusted content injections (`attached_context_ref`, `active_run_delta` title, `<existing_app_html>`, `initialRepoMapSection`) lacked `defangUntrustedMarkup`; `TOOL_REGISTRY.browser` drifted behind `external-tools.ts`.

## Decision

1. **Zero-List 3-Layer Verification Funnel**:
   - **Layer 0 (Zero-Token Physical Checks + Unforgeable Host Browser Receipt)**: Deterministic file/schema/completeness checks for every deliverable; for single-file HTML (`<= 1 MiB`), the host executes `verifyHtml` once and signs/attaches a `browser_smoke_receipt` bound to the HTML `sha256` so the acceptance pipeline verifies without spawning a second Chromium pass.
   - **Layer 1 (Default Main Fast-Track)**: Single or homogeneous documents/summaries (even with `acceptance_criteria`!), single-file HTML micro-apps with a valid host-verified zero-error Layer-0 browser smoke receipt (`browser_smoke_verified: true`), and external actions that already passed out-of-band `ApprovalGate` approval prior to execution (`external_commitment_preapproved: true`) stay on the fast track without launching an independent evaluator or a duplicate post-send human confirmation gate.
   - **Layer 2 (Independent Read-Only Clean-Room Evaluator)**: Triggered solely by three objective, zero-list structural signals:
     1. Structural complexity (multi-file `app_bundle`, multi-file code/patch edits, or multi-artifact cross-referenced sets).
     2. Unapproved irreversible external commitment (no prior human approval receipt).
     3. Explicit model escalation (`verify_depth: "deep"` on `delegate_worker` / brief) or automatic escalation when Layer-0 verification or a first repair attempt fails.
   - Calibrate `selectEvaluatorBudgetTier` proportionally to actual structural complexity (single-file HTML never defaults to 900s `deep`).
2. **Delete Legacy Regex & Closed-List Patch Debt**:
   - Replace `verdict.ts` prose regex guessing with structured verification evidence validation (verifying cited ledger entries are real, passing, and non-unavailable, and checking `uiArtifact` browser evidence structurally without keyword heuristics).
   - Delete `BOARD_DOMAIN_NOUNS`, `softenUnsupportedLengthBounds`, hardcoded `按等号.*` complaint regexes, brittle Chinese pause/stop interception in `main-turn-router.ts`, and `UNBACKED_DELIVERABLE_CLAIM_RE` in `acceptance-presentation.ts`; unify task-kind inference strictly on explicit structural deliverables/metadata without regex-overwriting `verificationBrief`.
   - Cache Main-turn runtime probes (`runtimeProfiles`, `sandboxStatus`, `browserStatus`) in background so chat turns read cached snapshots in 0ms instead of blocking up to 1.2s.
3. **KV-Cache Stability, Memory Integrity, Prompt Hygiene & Token Golden Tests**:
   - Split `immutablePrefix` and `semiStaticAnchor` into separate system blocks (`systemBlocks` / Anthropic multi-breakpoint caching) and populate `prefixSha256` telemetry on `ModelGateway` calls.
   - Quantize observation-masking cutoffs in `context-masking.ts` to fixed 8-message blocks (`Math.floor((len - keepRecent) / 8) * 8`) so historical prefixes remain byte-stable across turns.
   - Remove the arbitrary `LIMIT 60` sliding window in `loadContextRawMessages` (relying on token-budget compaction instead).
   - Share Worker `cacheKey` across runs by `(role, sandboxMode, modelId)` rather than sharding by `runId`.
   - Deduplicate injected memory across `USER.md`, `MEMORY.md`, `<pinned_facts>`, and `<recalled_claims>` (suppressing duplicate fallback dumps); fix `reconcileUserEdit()` to normalize `[YYYY-MM-DD]` prefixes and bullet syntax before diffing; remove dead `0.7 * vecSim` zero-caller branching and add claim superseding when newer high-confidence facts update the same topic/subject.
   - Deduplicate `appMode` Worker instructions and align `data:` URL guidance with `board-html.ts`; apply `defangUntrustedMarkup` to `attached_context_ref`, `active_run_delta`, `<existing_app_html>`, and `initialRepoMapSection`; sync `TOOL_REGISTRY.browser` with `external-tools.ts`; add **Prompt & Tool-Schema Token Budget Golden Tests**.

## Consequences

- Everyday tasks (summaries, verified single-file widgets, pre-approved emails) cut LLM calls and latency dramatically with zero loss of physical verification or approval safety.
- Prompt KV-cache hit rates stay stable across consecutive Main and Worker turns, while memory injection eliminates 4× repetition and edit corruption.
- Zero finite keyword/noun lists remain on the verification and routing hot paths, and token golden tests guard against prompt bloat regressions.
