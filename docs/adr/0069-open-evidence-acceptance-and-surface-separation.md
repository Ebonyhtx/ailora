# ADR-0069 · Open Evidence Acceptance, Presentation Surface Separation & Clean-Room Broker Mounts

- **Status**: Draft (Phase 0 hardening terms accepted and implemented 2026-12-19; main body to be frozen in Phase 2/3)
- **Scope**: Protocol / Approval / Watch / Worker / Orchestrator / Capabilities / Config / LLM / Interaction / Web UI / Docs / Testing
- **Amends (planned, completed in Phase 2/3)**: ADR-0040 (role/tool profiles), ADR-0041 (graded verification and acceptance lifecycle), ADR-0042 (deterministic check catalog), ADR-0047 (two-layer worker acceptance ownership), ADR-0051 (verifier boundary and human routing), ADR-0066 (sandbox deployment and package network)
- **Related**: ADR-0029, ADR-0036, ADR-0043, ADR-0057, ADR-0061, ADR-0064, ADR-0068

## 1. Context

The current acceptance system relies on a closed 25-check deterministic catalog, a bounded read-only verifier (12 tool calls / 90 s / 1,200 output tokens), and a single `micro_card` HTML presentation surface capped at 1 MiB. That design produced several structural limits:

- Large modern deliverables (bundled ESM apps, WASM/workers, multi-file static sites, datasets) do not fit a single 1 MiB inline HTML card and are rejected before evaluation.
- Verification is path-dependent: discrete `check_id` entries multiply per file format or stack, while genuine evidence collection is truncated by fixed verifier budgets.
- Presentation surface and acceptance carrier are conflated, so the delivery check cannot distinguish a safe inline card from a sandboxed app bundle.
- Sandbox jobs mount only a writable `/workspace`, with no read-only artifact input, no persistent job parameters, and no dedicated egress path.
- Several Phase 0 hardening issues must be fixed first without changing the existing architecture: client-trusted `biometric_verified`, duplicated/inconsistent CSP literals, classic-script-only parsing of `<script type="module">`, a missing `build` auto-check, `reconcileRoute` dropping human-routing fields on re-derivation, duplicated verifier verdict parsers, dual-read fallback for `llm_providers_v2`, and oversized/stale repository guidance.

This ADR establishes the target direction and records the Phase 0 preconditions that are already implemented. The full target contract (open evidence acceptance, presentation-surface separation, clean-room broker mounts, and the corresponding ADR amendments) is written and frozen in Phase 2/3 under the same ADR number.

## 2. Decision

### 2.1 Phase 0 hardening preconditions (implemented 2026-12-19)

These changes are wire/security tightening only; they add no database migration and do not expand the current check catalog.

- **Remove client-trusted biometric approval flag (C3)**: `biometric_verified` is removed from the approval decision input schema, server route, approval gate API/options, browser client payloads, and all approval response DTOs. The `approvals.biometric_verified` column remains as read-only history; new decisions always persist `0`. Future step-up verification requires server-side WebAuthn assertion verification over HTTPS with a registered passkey, never a client boolean.
- **Single-source micro-card CSP**: `packages/protocol` exports `MICRO_CARD_CSP` (`default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:;`) and `MICRO_CARD_SANDBOX` (`allow-scripts`). The web board bridge and the server browser engine use these constants instead of local literals. The unrelated settings/character page CSP remains separate and is explicitly documented as non-`micro_card`.
- **Safe presentation validation**: `/api/library/:id/raw` HTML responses always carry the shared micro-card CSP plus `X-Content-Type-Options: nosniff`. `POST /api/library/:id/promote-board` validates through the shared board sanitizer and static floor (size limit `MAX_BOARD_HTML_BYTES`, CSP-blocked eval rejection, classic/module script syntax parse, external-resource rejection) and returns `ERR_VALIDATION` instead of silently cleaning invalid input.
- **Real ESM syntax parsing**: a shared `apps/server/src/config/script-syntax.ts` parser built on `acorn@^8` (declared only in `apps/server`; never in `packages/protocol` or the web bundle) parses classic and module scripts without executing them. Both the acceptance catalog and interactive-app skill static check use it, attribute-aware for `<script type="module">`, so ESM `import`/`export` and top-level `await` are accepted while genuine syntax errors still fail. `node:vm` `Script` is no longer used.
- **Complete workspace auto-checks**: the finish auto-check order is `test → typecheck → lint → build`, skipping missing scripts, with an independent timeout for `build` so large builds are not cut off by the shared 45 s default.
- **Human routing preserved on reconcile**: both `deriveRouteDecision` calls in `reconcileRoute` pass `human_judgment_criteria` and `human_checkpoints`, and a route upgrade preserves/merges `human_checkpoint_required` and `human_checkpoint_reasons`.
- **One verifier verdict parser**: a shared strict JSON parser in `apps/server/src/worker/verifier-verdict.ts` accepts only `{"verdict":"pass|needs_fix|reject|unavailable","reasons":[],"required_changes":[]}` with bounded field lengths and rejects markdown fences, prose, and extra fields. Both worker and orchestrator consumers use it and keep fail-closed `unavailable` behavior. This parser is temporary and will be retired with the legacy verifier loop in Phase 3.
- **`llm_providers_v2` fail-closed read path**: runtime reads accept only valid canonical v2 configuration (or the built-in default catalog on a truly fresh installation with no model configuration keys). Corrupt v2 or unmigrated/invalid legacy data raises an explicit `ERR_MODEL_CONFIG_CORRUPT` error with quarantine/recovery guidance; there is no runtime fallback to `llm_catalog_v1`/`llm_profiles_v1`. The one-time startup migration in `BEGIN IMMEDIATE` remains the only legacy conversion path.
- **Repository guidance split**: `AGENTS.md` becomes a compact index under 20 KiB pointing to `docs/core/*` topic documents that preserve every hard constraint; a self-tested gate enforces the size limit and required anchors.

### 2.2 Target direction (to be completed in Phase 2/3)

- **Presentation surface separation**: deliverables declare a presentation surface (`micro_card` inline card vs `app_bundle` multi-file bundle). An `app_bundle` is served from an isolated per-bundle origin (`AILORA_BUNDLE_ORIGIN`, `<bundle-id>.bundles.<domain>` with a documented `*.localhost` fallback), rendered in an iframe with `sandbox="allow-scripts allow-same-origin"`, has no access to main-app cookies/tokens, and uses an explicit CSP profile. Bundle limits start at 64 MiB total, with per-file and file-count caps. Native storage isolation without a wildcard subdomain must be re-checked when implementing the fallback.
- **Clean-room broker mounts**: sandbox jobs receive an immutable read-only artifact mount, a writable scratch mount with quota, an evidence mount, and an explicit egress path backed by a singleton internal network and proxy rather than per-job network creation.
- **Open evidence acceptance and honest states**: the closed per-format check catalog converges on a small set of carrier-floor checks (safe to save/preview/download) while an independent evaluator gathers open evidence through a read-only generic tool profile. Acceptance reports honest states and never equates deterministic pass with verified pass; budget tiers support checkpointed continuation within `run.max_cost_usd`.
- **Formal amendments**: Phase 2/3 will revise ADR-0040/0041/0042/0047/0051/0066 for the new route names, honest four-state acceptance, evaluator profile, presentation surfaces, broker mounts, and migration/legacy read-only mapping. Phase 0 does not pre-empt those decisions.

## 3. Consequences

- Client-side approval booleans can no longer influence approval decisions, and approval responses no longer expose a misleading security signal.
- Micro-card CSP and static validation have one source of truth; invalid or unsafe HTML cannot be promoted silently.
- Modern ESM deliverables are no longer misclassified as syntax defects, and one parser implementation is shared across server consumers without inflating the web bundle.
- `build` is verified on finish with an adequate timeout, human routing survives route reconciliation, verifier output is parsed consistently, and corrupt model configuration fails loudly rather than silently falling back to stale legacy keys.
- Repository guidance stays loadable by tools while retaining all hard constraints in linked topic documents.

## 4. Tests

- `approval.test.ts` and approval route tests: client-supplied `biometric_verified: true` is ignored and never forwarded; new rows store `0`; `/api/approvals`, `/api/requests`, `/api/requests/:id`, `/api/attention/capsule`, `/api/cards/:id/interact`, and decide response JSON contain no `biometric_verified` key (there is no `GET /api/approvals/:id` route).
- Protocol board/CSP tests plus server route tests: one shared CSP constant used by web board bridge, browser smoke page, and library raw headers; `/raw` HTML carries CSP and `nosniff`; `promote-board` rejects oversized, eval-bearing, and external-resource HTML (including unquoted attributes, whitespace-padded values, `srcset`, CSS `url()`/`@import`, `<base>`, and meta refresh) and accepts valid cards; the shared external-resource scanner also backs interactive-app verification and the acceptance catalog.
- Model page/browser tests: `ERR_MODEL_CONFIG_CORRUPT` surfaces an error banner in Settings → 模型 with a save-to-recover path, and the error copy is localized in ZH/EN.
- `script-syntax.test.ts`, catalog and interactive-app tests: ESM `import`/`export`/top-level `await` and classic scripts parse; real syntax errors fail; `<script type="module">` is not reported as `deliverable_defect`.
- Worker acceptance tests: auto-check order includes `build`, missing scripts are skipped, and build timeout behavior is asserted.
- Human routing/acceptance tests: `check_only` reconciliation with human criteria upgrades to human checkpoint without losing flags.
- Verifier verdict parser unit and consumer tests: strict JSON accepted; fences, prose, extra fields, and oversized fields rejected; fail-closed `unavailable`.
- Model config tests: corrupt v2 fails explicitly with no legacy fallback; legacy-only install migrates once idempotently; fresh install uses defaults; error messages are redacted.
- `scripts/check-agents-docs.mjs --self-test` plus the `verify` gate: `AGENTS.md` stays under the size cap and all hard-constraint anchors remain present across `AGENTS.md`/`docs/core/*`.
