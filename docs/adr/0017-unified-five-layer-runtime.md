# ADR-0017: Unified Five-Layer Runtime, Hybrid Router, Peer Worker Runtime & Data-Driven Model Gateway

- **Status**: Superseded (historical five-layer narrative; superseded by ADR-0040/0041/0042/0047/0056; partially amended by ADR-0021)
- **Date**: 2026-12-13
- **Supersession (2026-12-19)**: The five-layer context-isolated narrative and hybrid router are superseded by two-layer agent roles (`main` → `worker`/`verifier`) plus background maintenance over 11 import-bounded server elements (ADR-0040/0041/0042/0047/0056). The peer worker runtime, watch read-only rule, and `ModelGateway` decision remain implemented.
- **Amendment (2026-12-14)**: ADR-0021 Wave 1 retired the semantic `HybridRouter` (`L0 -> L1 -> L2`, `isDocumentIntent`, SOP phrase matching) and the fixed five-primitive Interaction list in favour of one Agent Core with a `conversation` tool profile (`delegate_worker`, inline-memory whitelist) and explicit `/stop` `/run` control paths. The peer worker runtime, watch read-only rule, and ModelGateway remain in force; the five-layer boundary naming below is historical.
- **Scope**: Kernel Planes (`apps/server/src/{interaction,orchestrator,worker,watch,steward,llm,approval,vault}/`), Model Catalog (`packages/model-option-map/`), Wire Protocols (`packages/protocol/`), Database Schema (`0002_five_layer_runtime.sql`), Modular Settings UI (`apps/web/src/components/settings/`)

## Context

Earlier iterations placed execution and CRUD helper tools inside the conversational Interaction layer, relied on a zero-token serial run loop without worker-adapter parity, coupled UI configuration to hardcoded provider-option switches and fixed `256K` caps, and omitted explicit storage separation for user website credentials vs. model provider API keys.

To deliver a serene, low-cognitive-load companion interface backed by an industrial-grade personal agent kernel, the runtime must formally establish five context-isolated layers atop three cross-cutting enforcers without introducing external databases, proxies, or heavy runtime processes.

## Decision

1. **Five Independent Context-Isolated Kernel Layers + Three Cross-Cutting Enforcers**:
   - **Interaction (`CHAT`, `apps/server/src/interaction/`)**: Sole user-facing conversational voice. Non-blocking composer & stream dispatch (`auto | steer | queue`). Restricted strictly to 5 lightweight primitives (`present_question`, `present_media`, `dispatch_worker`, `steer_worker`, `inspect_worker`); holds zero workspace CRUD or heavy tool-execution code.
   - **Orchestrator (`ROUTER`, `apps/server/src/orchestrator/`)**: Hybrid three-stage dispatcher combining Stage L0 deterministic fast-path rules, Stage L1 acyclic SOP/DAG matching, and Stage L2 cached lightweight LLM planning (`prompt_cache_key` isolated to `router`). Drains a priority-ordered SQLite signal bus (`router_signals`: `urgent > normal > background` with active `dedup_key` coalescing) and executes runs concurrently across a bounded atomic slot pool (`max_concurrency = 3`) with `parked steer` support and `interrupt -> checkpoint -> resume`.
   - **Worker (`WORKER`, `apps/server/src/worker/`)**: Peer-equal execution plane unified behind `WorkerAdapter`. The built-in general agent (`builtin`) operates as an equal sibling to external adapters (`codex`, `claude_code`, `acp`, `http_agent`), equipped with 12 general-purpose core tools (`read`, `write`, `edit` with tiered fuzzy matching and atomic rollback, `glob`, `grep`, `shell` via `sandbox-broker`, `web_fetch`, `web_search`, `browser`, `mcp_call`, `spawn_subagent`, `ask_user`, `finish`), `2000-line / 50 KiB` output spill-to-disk budgets, and vetted domain playbooks (`SKILL.md` / built-in skills) including automated browser verification before publishing interactive micro-apps.
   - **Watch (`WATCH`, `apps/server/src/watch/`)**: Strictly read-only 4-concern observer over `v_active_runs`, `v_run_cost`, `run_checkpoints`, `run_steps`, and workspace deliverables (`liveness`, `progress` with repeated tool-call loop detection, `acceptance` with deterministic checks before budgeted rubric review, and `cost` with 80%/100% thresholds). Enforced at compile/lint time (`eslint-plugin-boundaries`) to never mutate `runs.status`, mutate prompts, import capabilities/vault, or message users directly. Emits deduplicated `watch_findings` and signals `ROUTER`, triggering the `max_reopens = 3` circuit breaker.
   - **Attention (`ATTENTION`, `apps/server/src/steward/`)**: The background spinal cord composed of 5 context-isolated sub-modules (`PostTurnExtractor` with 6-gate quote verification, `ThreadCompactor` with dual 65%/90% thresholds + `BodyAfterPrefix` cache preservation, `DreamingConsolidator` with `light/deep/rem` stages and untrusted-origin isolation, `AttentionTriage` with `NO_REPLY` silence + unconstrained user-configured daily interruption budget + autonomous upkeep of Watch targets/Collection/Footprints, and `IdentityProjector` syncing `IDENTITY.md`/`SOUL.md`/`MEMORY.md` with zero hardcoded fallback preferences) plus `Housekeeping` (`tasks/` TTL, WAL checkpoints, disk quotas, backup drill).
   - **Cross-Cutting Enforcers**:
     - **Model Gateway (`apps/server/src/llm/` + `packages/model-option-map`)**: Protocol-agnostic reasoning preservation across multi-step turns, automatic `prompt_cache_key` with HTTP 400 `unfitFields` graceful downgrade, Anthropic cache breakpoints without extra system messages, `cache_status = 'unknown'` exclusion from cache hit-rate calculations, 10-class error taxonomy with cooldowns, and pre-call budget gates.
     - **Approval (`apps/server/src/approval/`)**: Fail-closed out-of-band gate preserving strict human sign-off for payments, external transmissions, and destructive deletes.
     - **Vault (`apps/server/src/vault/`)**: Encrypted credential store (`vault.enc`) separating model API credentials completely from personal website credentials (`personal_vault_items`).

2. **Pure Data-Driven Model Catalog & Parameter Mapping (`packages/model-option-map/`)**:
   - Five-tier deterministic rule precedence (`modelRules -> modelApiRules -> providerSiteRules -> templateModelRules -> builtinProviderModelRules`) supporting `chat`, `embedding`, `image`, and `video` models without artificial `256K` output ceilings.
   - Restricted deterministic CEL evaluator (zero `eval`/`new Function`) + ordered RFC 7396 JSON Merge Patch compiler driving per-model capability detection, supported reasoning levels, and protocol-specific request payloads, plus sparse user overlays and signed remote catalog synchronization.

3. **Multi-Question Structured Cards, Selective `.zip` Archive & True Day-0 Reset**:
   - Unified `interaction_cards` table supporting 1-4 mixed single-select, multi-select, text, and theme questions per card with strict `options.length >= 2` enforcement on choice questions; only explicit safety approvals lock top companion presence into `'wait'`.
   - Zero-dependency `.zip` backup/restore with category checkboxes (`chat_memory`, `goals_apps`, `preferences`, `collection_media`, `encrypted_vault`), SQLite `VACUUM INTO` consistent snapshotting, live size previews, and dry-run restore verification.
   - True Day-0 Reset wiping user state, conversation branches, claims, media files, `model_usage`, and client UI preferences cleanly while preserving append-only `audit_logs`.

## Consequences

- `CHAT` stays fast, calm, and token-efficient while `WORKER` gains production-grade general engineering capability equal to external agent runtimes.
- Every LLM-calling layer owns a byte-stable prompt prefix, isolated cache key, and attributable token/cost ledger (`layer` column in `model_usage`).
- Provider-grouped UI settings and personal safe-vault separation eliminate configuration friction and credential leakage.
