# ADR-0075: Single Model Binding, User-Authoritative Reasoning & Provider-Owned Replay

- **Status**: Accepted (2026-12-23; Phase 1–2 implemented)
- **Date**: 2026-12-23
- **Domains**: LLM / Config / Worker / Interaction / Orchestrator / Steward / DB / Backup / Protocol / Docs / Testing
- **Amends**: ADR-0069 (removes the global worker/evaluator reasoning-disable rule and the cache-floor-as-release-red-line assumption from its acceptance notes; clean-room evaluator boundaries remain unchanged), ADR-0057 (single-source model config now resolves reasoning through one binding), ADR-0016 (`scenarioReasoning` semantics made explicit for all three user tiers)
- **Related**: ADR-0002, ADR-0008, ADR-0041, ADR-0047, ADR-0070

## Context

The Settings page exposes three user-facing model/thinking tiers:

- `日常与主谈` (`dialogue`)
- `深度与创作` (`creation`, including worker/evaluator execution)
- `轻快与后台` (`quick` / `watch` / `steward`)

However, runtime reasoning decisions were split across settings, profile defaults, gateway scenario resolution, per-call `disableReasoning` flags, and provider-specific `reasoningParamMap` handling. Worker/evaluator/presentation/background call sites forced `disableReasoning: true`, so the user's visible tier setting could be silently overridden. This originated as a cache optimization under a 97% warm-cache E2E target: historical provider CoT replay could perturb prefix cache, so call sites suppressed reasoning instead of fixing provider-owned replay semantics.

Replaying reasoning is a transport/provider concern, not a user-role policy. Provider adapters already exist to normalize prompt prefixes, raw tool-call bytes, and reasoning history. Disabling model reasoning globally for a role to protect a metric violates the product contract and makes cache metrics an implicit architecture authority.

## Decision

### 1. User settings are the single authority for reasoning level

- No task-complexity classifier, no automatic downgrade, no hidden profile override, and no call-site `disableReasoning` are permitted.
- Resolution precedence (evaluated once per scenario/turn/run, producing an immutable `ResolvedModelBinding`):
  1. Explicit `scenarioReasoning[scenario]` (`dialogue` / `creation`).
  2. `'default'` or unset → the assigned model profile's `reasoningEffort`; if absent or `'default'`, no explicit reasoning field is sent.
  3. Lightweight tier (`quick` / `watch` / `steward`) shares one policy; legacy storage is read in `quick → watch → steward` order. `'default'` means **auto economy**: the first declared public level in the model's effective `reasoningLevels`; if the model declares none, no reasoning adjustment is sent.
- Effective reasoning levels come from the model config's explicit `reasoningLevels` first, then catalog/capability inference. Empty list means a non-reasoning model.
- Explicit levels must be declared by the effective model; `off`/`disabled`/`none` are canonicalized to the model-declared off alias. Invalid explicit levels fail config validation (save/update) and fail closed on resolve for legacy corrupt data — never silently replaced with a lower level.
- Fallback candidates:
  - explicit scenario level: a fallback that does not declare the level is skipped;
  - model default / auto economy: each fallback computes from its own declaration;
  - fallback never downgrades an explicit user choice. If none is eligible, fail with an explicit error.

### 2. One immutable binding; gateway owns execution

- `ModelGateway.generateText` / `streamText` accept a scenario or a resolved binding; `disableReasoning` is removed from the request contract and candidate loop.
- Model object construction and provider-option compilation use the same resolved candidate.
- User-facing scenarios:
  - `dialogue`: main turn, main-turn correction retry, user-visible acceptance presentation.
  - `creation`: worker loop, evaluator/clean-room verifier, vision analyzer, interactive app generation.
  - `quick`/`watch`/`steward`: title generation, background memory/steward jobs, plugin dry-run judge, watch tasks.
- Non-user-facing helper calls must use an explicit lightweight scenario (or an explicit auxiliary resolver with the same declared-level semantics); they may not force a hidden `off`.

### 3. Provider adapters own wire dialect, replay, and output budget

- `reasoningParamMap` / provider option maps are compiled once per binding (bounded cache), not re-parsed per request; existing fail-closed evaluator, top-level allowlist, and prototype-pollution protections remain.
- Reasoning history replay is provider/protocol-owned:
  - OpenAI-compatible (DeepSeek-style relays): deterministic historical reasoning projection, raw tool-call argument preservation, and explicit `reasoning_content: ''` placeholder where required; no prefix drift across steps; rejected-history repair keeps the placeholder for tool-call messages.
  - Anthropic: preserve same-model/provider thinking + signature; strip cross-model or rejected reasoning and carry a repair marker so later requests keep a stable prefix.
  - OpenAI Responses: preserve matching-model/provider encrypted reasoning with `store: false` and required `include: ['reasoning.encrypted_content']` on every reasoning-capable model (including model-default, which sends no explicit effort field); strip cross-model.
  - Google: preserve same-model thought signatures; strip cross-model signatures.
  - Unmarked legacy reasoning/signatures (written before source stamping) fail closed and are stripped rather than replayed cross-model; evaluator multi-round carried history preserves provider-owned reasoning parts and only drops assistant prose.
  - Gateway 400 self-healing never strips `reasoning_effort`/`reasoning_content` on unrelated errors and never persists a reasoning-field strip route-wide; only an explicit provider field-unsupported error may strip that field for the current call, while rejected reasoning metadata follows the replay repair path.
- Output budgets account for enabled reasoning:
  - disabling/off levels or non-reasoning models keep existing compact caps and the 65,536 default clamp;
  - explicit non-off reasoning uses the model's configured/inferred `maxOutputTokens` (no silent 65,536 truncation of thinking) while run cost/token budgets remain enforced;
  - model-default on a reasoning-capable model sends no explicit reasoning field: tight caller caps reserve shared thinking headroom capped by the model ceiling / 65,536 route clamp (for example evaluator 4,096 -> 12,288), while requests with no explicit caller cap keep the compact 65,536 route clamp to avoid provider-default overthinking; model-default does not fail closed on a smaller model ceiling because no explicit thinking budget is sent;
  - Anthropic guarantees `max_tokens >= thinkingBudget + visible output` or fails with a clear budget error;
  - per-role tight caps that existed only because reasoning was disabled are removed or routed through the shared output-budget policy.

### 4. Cache is observability, not a behavior-switching gate

- `scripts/e2e-agent.mjs` reports warm cache separately per `usage_scope` / context (main turn, worker, verifier, sidecar, steward), excluding each context's cold first call rather than aggregating all planes and failing the release. Cache floors remain diagnostic metrics; they never change model/reasoning settings.
- Deterministic prefix-byte and provider replay tests remain mandatory. Cost and total token budgets remain hard run limits.
- Add nullable `model_usage.usage_scope` via forward-only migration `0042` to distinguish main-turn/sidecar/worker/verifier/steward usage without altering existing rows.
- `AGENTS.md`, `docs/core/06-verification-gates.md`, `docs/13-performance-and-efficiency.md`, and `docs/17-implementation-status.md` are updated in the same implementation pass.

## Consequences

- Settings page values become truthful for worker/evaluator/presentation/background calls.
- Worker/evaluator may spend more on reasoning when the user selects a reasoning-enabled default; run budgets (`max_cost_usd`, token caps) remain the cost guard.
- Provider-specific cache work moves into adapter tests rather than role policy.
- Existing saved V2 configs remain readable; `reasoningLevels` round-trips without a data migration. Migration `0042` is additive and nullable.
- ADR-0069's cache-related "worker/evaluator reasoning disabled" implementation note is superseded by this ADR; its clean-room evaluator safety and acceptance boundaries are unchanged.
