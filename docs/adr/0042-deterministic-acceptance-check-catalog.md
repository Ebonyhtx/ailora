# ADR-0042: Closed Deterministic Acceptance Check Catalog & Check-Only Delivery Gate

- **Status**: Accepted (2026-12-16)
- **Date**: 2026-12-16
- **Domain**: Watch / Orchestrator / Worker / Interaction / Protocol / Testing
- **Amends**: ADR-0024 (acceptance gate), ADR-0028 (runtime eval), ADR-0037 (resilient app delivery), ADR-0041 (graded verification & route mapping)

## Context

Acceptance currently mixes three different judges in one path:

- `WatchObserver.inspectAcceptance` performs deterministic checks (persisted sandbox/workspace
  verdicts, summary/plan state) and can also call a model to "judge whether the finished
  deliverables satisfy every acceptance criterion".
- The post-turn validator guesses model intent from Chinese sentence patterns.
- Semantic quality has no bounded, read-only verifier role.

The frozen architecture separates them cleanly:

| Judge | Decides | Nature | Owner | Outcome |
| :--- | :--- | :--- | :--- | :--- |
| Deterministic check (the scale) | Artifact facts | Binary, reproducible, machine-decidable | Runtime read-only hard gate `watch/` | Failure → `deliverable_defect`/`missing_artifact` → decision table dispatches worker repair; report only |
| Verifier subagent (quality inspector) | Semantics / requirement consistency / quality | Read-only judgment with reasons/suggestions | Dispatcher-dispatched read-only subagent (ADR-0041 trigger) | `pass`/`needs_fix`/`reject`/`unavailable` back to dispatcher; cannot override a failed check |
| Post-turn intent guesser (legacy) | Guesses model intent/Chinese sentence claims | Patches that inevitably miss or misfire | Deleted (ADR-0041 §7) | Replaced by `ActionReceipt` reference invariants; no renamed revival |

This ADR freezes the **deterministic check catalog, its closed `check_id` set, the
`CHECK_ONLY_ARTIFACT_KINDS` whitelist, failure classification, static-fallback warning
semantics, and the ADR-only expansion process**. Phase 2 implements it; Phase 0 changes no
behavior.

## Decision

### 1. Deterministic check is a runtime read-only gate, not an Agent

- `WatchObserver.inspectAcceptance` is retained and narrowed into the closed deterministic check
  gate. It is **not** an Agent, not a subagent, occupies no role/depth (ADR-0040), and is not
  subject to `MAX_SUBAGENT_DEPTH`.
- It runs **before** any verifier. It is strictly fact-only:
  - **No LLM calls, no semantic prompts, no content-quality judgment.**
  - **No artifact modification, no fix, no retry, no suppression.** It only reports.
  - It may record read-only findings/acceptance evidence rows; it must not mutate run state,
    artifacts, plan steps, or prompts; orchestration decides repairs/reopens via the decision
    table.
- Check results use exactly four statuses: `passed | failed | unavailable | not_applicable`.
  `skipped` is forbidden (it must never mask unavailability). Static fallback must carry an
  explicit warning code (`WARN_BROWSER_SMOKE_UNAVAILABLE`) and follow ADR-0037.
- Evidence is recorded in the handoff's `acceptance_evidence` (ADR-0041) with
  `{ check_id, kind, status, summary_ref, evidence_ref?, warning_code? }`. Deterministic check
  evidence uses `kind: 'deterministic' | 'sandbox' | 'browser' | 'static'`; verifier semantic
  evidence uses `kind: 'verifier'` (referencing its `VerificationDecision`) in the same evidence
  array or `verification_refs` and can never overwrite a failed deterministic check.
- A deterministic check failure maps to `failure_class: 'deliverable_defect'` (missing artifact
  maps to `'missing_artifact'`). There is **no** `check_failed` failure class. The check layer
  does not repair and does not decide retries; the dispatcher applies the ADR-0041 decision table
  (worker repair up to `MAX_AUTO_ACCEPTANCE_RETRIES = 2`, `MAX_RETRY_COST_USD = 0.50`, idempotency
  keys, rerun checks, then verify).

### 2. Closed artifact families and deterministic check catalog

`CHECK_CATALOG_VERSION = '2026-12-16.v1'`.

Artifact families and their closed check lists (facts only, no runtime selection). The family
identifiers are exactly `web_app`, `document`, and `data_result`:

| Artifact family | Artifact kinds (`artifact_kind`) | Deterministic check IDs | Fact decided |
| :--- | :--- | :--- | :--- |
| `web_app` (web page / app) | `static_html` (the only `web_app` kind eligible for `check_only`) | `web.file_exists_readable`, `web.size_within_limit`, `web.syntax_parse`, `web.static_self_contained_csp`, `web.browser_render_smoke` | File exists/readable; ≤ 1 MiB (1,048,576 bytes raw and sanitized); HTML/JS syntax parse; self-contained + CSP-safe (no `eval`/`Function`/string timers); opens/renders with zero console/page errors when a browser sidecar/CDP is available |
| `document` | `markdown_document`, `plain_text_document` | `doc.file_exists`, `doc.non_empty`, `doc.encoding_format_parseable`, `doc.links_reachable` | File exists; non-empty; encoding/format parseable; links reachable (reachability only, never content quality) |
| `data_result` | `json_data`, `csv_data` | `data.parse_ok`, `data.schema_valid`, `data.required_fields_types`, `data.value_ranges_constraints` | Parse succeeds; schema valid; required fields/types present; numeric ranges/contract constraints hold |

Closed whitelist:

```ts
export const CHECK_ONLY_ARTIFACT_KINDS = [
  'static_html',
  'markdown_document',
  'plain_text_document',
  'json_data',
  'csv_data',
] as const;

export const CHECK_CATALOG_VERSION = '2026-12-16.v1';
```

Closed `check_id` catalog (unknown IDs are rejected by protocol/version validation, never
ignored):

```text
web.file_exists_readable
web.size_within_limit
web.syntax_parse
web.static_self_contained_csp
web.browser_render_smoke
doc.file_exists
doc.non_empty
doc.encoding_format_parseable
doc.links_reachable
data.parse_ok
data.schema_valid
data.required_fields_types
data.value_ranges_constraints
```

Acceptance criteria on the `check_only` route are structured predicates:

```ts
interface CheckCriterion {
  check_id: string; // must exist in the closed catalog above
  params?: Record<string, unknown>; // e.g. schema, required_fields, value_ranges; parsed and validated by that check
}
```

### 3. Static browser-smoke fallback and unavailable semantics

- `web.browser_render_smoke` when a managed browser/CDP sidecar is available and runs: `passed`
  when loading/rendering reports zero console/page errors, `failed` when the browser reports
  errors.
- When no browser sidecar/CDP is available: the check is recorded as `unavailable` with
  `warning_code: 'WARN_BROWSER_SMOKE_UNAVAILABLE'` and `smokeTestedInBrowser: false` — never
  rewritten to `passed`. ADR-0037 explicitly permits the deterministic static floor (the other
  web checks passing) to keep the deliverable eligible, preserving and surfacing the explicit
  warning in verification evidence and user-safe notes.
- A browser verification attempt that throws fails closed (`failed`), never silently static-pass.
  If a static check fails, the result is `failed` regardless of browser availability.
- Any other check `unavailable` has no permitted fallback: it must not be silently treated as
  pass; it maps to `failure_class: 'verifier_unavailable'`/needs-user-decision and `main`
  explicitly tells the user (no auto-pass).

### 4. Check-only gate and route mapping examples

`check_only` is valid only when the server proves all of:

1. Exactly **1** artifact;
2. `artifact_kind` is in `CHECK_ONLY_ARTIFACT_KINDS`;
3. Every acceptance criterion is a structured predicate whose `check_id` is in the closed catalog
   (no free-text/semantic/aesthetic/accuracy/interaction criterion);
4. No external commitment;
5. Manifest is complete and no required brief field is missing.

Any deviation fails closed: multiple artifacts, semantic/free-text criteria (R-COMPLEX-01),
non-whitelisted known kinds (R-COMPLEX-02), unknown/undeclared kinds, invalid/missing declared
`check_id`s or incomplete manifests (R-COMPLEX-FC-01), or external commitment (`external_commitment`)
upgrades the route (ADR-0041 §3). The server re-derives and validates `RouteDecision`; the
worker/main cannot declare simplicity in free text.

Route examples frozen as part of the contract (new examples/entries require an ADR amendment plus
regression tests):

| Rule | Example | Expected result |
| :--- | :--- | :--- |
| `R-SIMPLE-01` | One `static_html` deliverable; criteria are `web.file_exists_readable`, `web.size_within_limit`, `web.syntax_parse`, `web.static_self_contained_csp`, `web.browser_render_smoke`; no aesthetics/interaction/content semantics | `check_only`: deterministic checks pass → single main presentation turn (30s / 300 tokens), **0 verifier calls** |
| `R-SIMPLE-01` | One `markdown_document`/`plain_text_document` converted from provided text; criteria are `doc.file_exists`, `doc.non_empty`, `doc.encoding_format_parseable`, `doc.links_reachable` | `check_only`, 0 verifier calls |
| `R-SIMPLE-01` | One `json_data`/`csv_data` conversion with concrete schema/fields/ranges mapped to `data.parse_ok`, `data.schema_valid`, `data.required_fields_types`, `data.value_ranges_constraints` | `check_only`, 0 verifier calls |
| `R-COMPLEX-01` | Single `static_html` file with criteria requiring aesthetics, brand tone, accuracy, or usability; interactive to-do app (single HTML artifact); industry report/creative copy; data analysis with conclusions; any natural-language semantic/free-text criterion | `check_plus_verifier`: check → verifier → single main acceptance/presentation turn (60s / 600 tokens) |
| `R-COMPLEX-02` | Report + chart + summary whose numbers must agree; research requiring external fact verification with citations; multi-file app/code change; dynamic content; known/declared artifact kind not in the `check_only` whitelist (e.g. `code_patch`) | `check_plus_verifier` |
| `R-COMPLEX-FC-01` | Unknown/undeclared artifact kind; a declared structured check criterion with missing/invalid/unknown `check_id`; missing manifest/brief field | `check_plus_verifier` (fail-closed) |
| `R-EXT-01` | External send/publish/submit/booking, or deliverable before payment — even one small file | `external_commitment`, never `check_only`; approval remains independent and per-action |
| `R-NONE-01` | Chat, Q&A, pure reminder, artifact-less lightweight action (even with acceptance text) | `none`, no verifier |

Rule matching precedence is fixed by ADR-0041 §3 (`R-EXT-01` → `R-NONE-01` → `R-SIMPLE-01` →
`R-COMPLEX-FC-01` → `R-COMPLEX-02` → `R-COMPLEX-01`; first match wins) so `matched_rule_id` is
unique and deterministic. A known/declared artifact kind that is not in the `check_only` whitelist
maps to `R-COMPLEX-02`; an unknown/undeclared kind, missing field/manifest, or a declared
structured criterion with an invalid/missing `check_id` maps to `R-COMPLEX-FC-01`. Natural-language
semantic/free-text requirements are intentional semantic criteria and map to `R-COMPLEX-01`, not
`R-COMPLEX-FC-01`.

### 5. Failure classification and check layer red lines

- Deterministic check `failed` → `deliverable_defect`; file/artifact missing → `missing_artifact`.
  Both go to the ADR-0041 decision table: the dispatcher dispatches worker repair (prefer original
  worker; otherwise a new worker with check feedback/evidence), reruns deterministic checks, then
  re-verifies if the route requires a verifier. Retry cap `MAX_AUTO_ACCEPTANCE_RETRIES = 2`,
  cost cap `MAX_RETRY_COST_USD = 0.50` (and `<= run.max_cost_usd`), idempotency key on every
  retry; counts/cost persist at task level.
- The check layer must never repair, modify, retry, suppress, or auto-reopen artifacts/runs.
- A verifier can never override a `failed` deterministic check; check always runs before the
  verifier. A verifier `unavailable` is never auto-pass; `main` asks the user.
- Three anti-bloat red lines (hard):
  1. **Check decides facts only, never semantics.** Adding "content quality", "copy is
     appropriate", "matches user intent", or similar semantic judgments to a check is rejected —
     that belongs to the verifier.
  2. **The check list is closed.** A new check requires amending this ADR with: the exact fact it
     decides, why a machine can decide it, how failures classify, simple/complex examples, and
     regression tests; bump `CHECK_CATALOG_VERSION` (and `mapping_version` if routing changes).
     Incident-driven "last time we missed X, add check X" is forbidden.
  3. **Check failure goes to the decision table.** The check layer only reports; repair is a
     worker action dispatched by the dispatcher, never logic inside the check.

### 6. Phase 2 implementation and verification

- Refactor `WatchObserver.inspectAcceptance` to evaluate the closed catalog and emit structured
  `acceptance_evidence` with the frozen `check_id`/status/warning fields; keep it read-only and
  fact-only.
- **Delete** the model-based semantic acceptance judgement from the check path (the `watch`
  scenario acceptance LLM call and its semantic prompt); semantic evaluation moves exclusively
  to the bounded read-only verifier subagent (ADR-0041). `containsInternalFailureLeak` and the
  post-hoc sentence validator are not part of the check layer.
- Wire `SubagentHandoff.acceptance_evidence` and `RouteDecision` validation: server rejects
  `check_only` with free-text criteria, multiple artifacts, unknown artifact kinds, unknown
  `check_id`s, or external commitment; `check_only` passes flow directly to one main presentation
  turn with zero verifier calls.
- Preserve ADR-0037 static-floor semantics and real-browser-error failure.
- Verification required before Phase 2 acceptance:
  - Unit/integration tests for each catalog family's pass/fail/unavailable cases: web syntax/static
    failure, real browser error failure, no-sidecar static fallback with
    `WARN_BROWSER_SMOKE_UNAVAILABLE`, document empty/unparseable/broken link, data schema/range
    errors, missing artifact classification.
  - Ordering & non-override tests: deterministic check runs before verifier; verifier cannot
    override a failed check; check `unavailable` is never auto-passed; check layer makes zero LLM
    calls and performs zero artifact writes.
  - Route mapping tests: the R-SIMPLE/R-COMPLEX/R-EXT/R-NONE/R-FC examples above (including
    server-side rejection of `check_only` free-text/multi-artifact/unknown kind and
    `external_commitment` never `check_only`).
  - Repair loop tests: check failure → worker repair (max 2, cost cap, idempotency key) → rerun
    check → verify/deliver; user sees only final result; exceeding caps is explained.
  - E2E: simple deliverable makes 0 verifier calls and one main presentation turn; complex/external
    goes check → verifier → main single acceptance/presentation turn; **failed check cannot be
    overridden by verifier**; verifier unavailable never auto-passes.

## Consequences

- Deterministic facts are weighed by a closed, versioned, reproducible machine gate; semantic
  quality is judged only by a separate bounded read-only verifier when the frozen trigger predicate
  requires it.
- Simple deliverables avoid an unnecessary verifier call and are delivered by one short main turn;
  complex/external deliverables get explicit semantic verification under hard caps.
- The check layer cannot grow into an accidental blacklist or auto-repair loop: additions require
  an ADR amendment with facts/examples/tests, and failures always route to dispatcher decisions.
- Legacy mixed judging (LLM semantic evaluation inside `watch/` acceptance and regex claim
  guessing) is removed in Phase 2/3 rather than extended; legacy data-shape compatibility remains
  read-only for release N and is deleted at N+1 (ADR-0041 §11).
