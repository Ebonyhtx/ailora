# ADR-0041: Structured Handoffs, Graded Verification, Action Receipts, Streaming & Delivery Lifecycle

- **Status**: Accepted (2026-12-16); **amended by ADR-0047 (2026-12-17)** — coordinator acceptance ownership removed; single worker pipeline; pipeline verifier runs are root runs; **amended by ADR-0051 (2026-12-17)** — verifier boundary narrowed, `human_checkpoint` route/`R-HUMAN-01` + mapping version `2026-12-17.v1`, human evidence kind; **amended by ADR-0061 (2026-12-18)** — runtime-appended confirmation/fallback prose removed, model answers from real receipts, error states no assistant bubble; **amended by ADR-0069 (2026-12-20)** — `app_bundle` presentation surface added; **amended by ADR-0069 (2026-12-20) Phase 3** — routes converge to `none|surface_only|independent_eval` + orthogonal human gate, mapping `2026-12-20.v1`, honest four-state acceptance, old routes/states read-only; bundle verification uses the existing deterministic → repair → verifier → main presentation lifecycle with route-intercepted managed-browser checks
- **Date**: 2026-12-16
- **Domain**: Interaction / Orchestrator / Worker / Watch / LLM Gateway / Protocol / DB / Testing
- **Amends**: ADR-0017 (runtime), ADR-0021 (one Agent Core), ADR-0027 (delivery), ADR-0028/0029 (runtime contract), ADR-0036 (model acceptance), ADR-0037/0038/0039 (presentation, permissions, hands-off delivery)

## Context

The runtime has four structural gaps that incremental patches cannot close:

1. The presentation exit (`composeAiloraRunReply`) is a single no-tool rewrite call that cannot
   inspect artifacts, verify links/numbers, choose partial delivery/retry, or stay quiet.
2. Direct turns have a shadow execution protocol: one streamed text can both call tools and claim
   completion; the runtime only guesses intent afterwards via Chinese sentence-pattern regexes.
3. Text sanitation is a blacklist scattered across gateway, router, main, worker, SOPs, and app;
   every new malformed provider output adds a new rule.
4. Failure is translated to the user instead of routed back to the dispatcher for silent repair,
   retry, degradation, or escalation.

This ADR freezes the **structured handoff, graded verification trigger, route mapping, failure
decision table, numeric caps, main-Agent acceptance/presentation turn, action-receipt contract,
dual-mode streaming, single text-projection boundary, recovery semantics, progress states, and
one-release legacy-data compatibility window**. All behavior paths are executed by later phases
(Phase 2–5); Phase 0 changes no behavior.

## Decision

### 1. Frozen verification trigger predicate

```text
needsVerifier = hasExternalCommitment || hasComplexDeliverable
```

- This is a logical **OR**, not AND. Any single side triggers the verifier.
- `hasExternalCommitment`: the Run involves an external commitment or outbound action (send
  message/email, publish, submit, book, delivery content before payment, etc.). Payment and
  outbound actions still require independent approval; verification never replaces approval.
- `hasComplexDeliverable`: a deliverable exists and at least one acceptance requirement cannot be
  completely decided by the closed deterministic check catalog in ADR-0042 and requires semantic
  checking or user-intent alignment (multiple artifacts, open-ended content quality, facts/data
  interpretation requiring verification, dynamic web interaction, etc.).
- **Simple deliverable (`check_only`):** exactly one artifact + every acceptance requirement is in
  the closed deterministic check catalog + no external commitment. After deterministic checks pass,
  `main` delivers directly in **one presentation turn**; the verifier is **not** started.
- **Ordinary task with acceptance criteria but no deliverable:** the verifier is **not** started
  (frozen; not left open). If artifacts exist, only applicable deterministic checks run; `main`
  decides.
- Chat, Q&A, pure reminders, artifact-less lightweight actions: verifier is not triggered.
- Routing is derived by the server from structured brief fields and the closed mapping table, not
  by runtime model judgment and not by a worker/agent declaring itself "simple". If `check_only`
  cannot be proven, fail closed to `check_plus_verifier`.
- **Order of execution:** worker handoff → deterministic check (hard gate) → failure follows the
  decision table immediately (do not waste a verifier) → after check passes (or the ADR-0037
  explicitly allowed static floor path), apply `needsVerifier` → dispatcher decision → `main`
  presentation.
- The verifier cannot override a failed deterministic check. Only a passed check (or the
  ADR-0037-permitted static fallback carrying its explicit warning) may enter semantic
  verification.
- Verification unavailable (verifier model failure, insufficient balance, timeout): verdict
  `unavailable`; **never auto-pass**. `main` explicitly tells the user verification is unavailable
  and asks whether to accept the risk or retry later.

### 2. Structured Handoff (`SubagentHandoff`)

Workers no longer produce free-text summaries as user-reply source material. Every subagent
returns (and the runtime persists) this fixed structure:

```ts
export type VerificationRoute =
  | 'none' // chat/Q&A/reminders/no deliverable and no external commitment
  | 'check_only' // simple deliverable: all acceptance requirements decidable by closed checks
  | 'check_plus_verifier' // complex deliverable: needs semantic verification
  | 'external_commitment' // external commitment/outbound: semantic verification required (approval separate)
  | 'human_checkpoint'; // ADR-0051: deterministic floor then human delivery checkpoint, zero verifier

export interface SubagentHandoff {
  handoff_id: string;
  run_id: string;
  parent_run_id?: string;
  role: 'worker' | 'coordinator';
  status: 'completed' | 'failed' | 'blocked_needs_user' | 'partial';
  brief: {
    goal: string;
    constraints: string[];
    expected_deliverables: string[];
    acceptance_criteria: string[];
    workspace_ref: string;
    // Derived by the dispatch protocol + closed mapping table and validated by the server;
    // never freely filled by a worker or decided by a runtime model.
    verification_route: VerificationRoute;
    trigger_reasons: string[]; // closed RouteReasonCode list, e.g. ['external_commitment', 'semantic_criteria']
  };
  artifacts: Array<{
    artifact_id: string;
    title: string;
    kind: string;
    library_item_id?: string;
    board_id?: string;
    path_ref?: string;
    mime_type?: string;
    sha256?: string;
    bytes?: number;
  }>;
  acceptance_evidence: Array<{
    check_id: string;
    kind: 'deterministic' | 'sandbox' | 'browser' | 'static' | 'verifier' | 'human';
    status: 'passed' | 'failed' | 'unavailable' | 'not_applicable';
    summary_ref: string; // internal evidence reference, never user copy
    evidence_ref?: string;
    warning_code?: string; // e.g. static fallback warning, see ADR-0037
  }>;
  failure?: {
    failure_class:
      | 'deliverable_defect'
      | 'missing_artifact'
      | 'worker_failed'
      | 'needs_user_decision'
      | 'approval_required'
      | 'verifier_unavailable'
      | 'billing_quota'
      | 'transient_provider';
    internal_code?: string; // internal decision use only
    user_safe_summary_key: string; // fixed semantic key, not free-text error copy
    retryable: boolean;
    next_action_hint?: 'repair' | 'retry' | 'degrade' | 'ask_user' | 'pause_for_billing';
  };
  unresolved: string[];
  retry: {
    attempt: number; // starts at 0
    max_attempts: number; // initial 2 (MAX_AUTO_ACCEPTANCE_RETRIES)
    cost_usd: number;
    idempotency_keys: string[];
  };
  resume_state: {
    completed_steps: Array<{ step_id: string; summary: string; evidence_ref?: string }>;
    current_step?: string;
    resume_token?: string;
    artifacts_so_far: string[];
  };
  verification_refs?: string[]; // coordinator summary references its workers' verification decisions
  // Internal report separated from presentable facts:
  internal_report_ref?: string; // controlled internal record, never directly user copy
  presentation_context: {
    title: string;
    deliverable_titles: string[];
    has_deliverables: boolean;
    is_interactive_app: boolean;
    user_safe_notes: string[]; // safe facts the main Agent may cite when presenting
  };
}
```

Closed `RouteReasonCode` list (structured enum; new codes require an ADR amendment and regression
tests):

```text
no_deliverable_no_external_commitment
external_commitment
single_allowlisted_artifact_all_criteria_mapped
semantic_criteria
interactive_semantics
user_intent_alignment
multi_artifact
cross_artifact_consistency
external_fact_check
dynamic_content
artifact_kind_not_allowlisted
missing_field
unknown_artifact_kind
incomplete_manifest
unmapped_criterion
```

Handoff constraints:

- `internal_code`, raw errors, tool names, paths, and stack traces live only in internal fields
  or the internal report; they never enter `presentation_context`.
- `main`'s acceptance/decision step may read internal fields through structured decision metadata
  or read-only tools, but the final user-facing presentation step receives only
  `presentation_context + VerificationDecision + safe artifact information`, reducing internal
  vocabulary in prompts at the source.
- A deterministic-check failure is classified as `deliverable_defect` (missing artifact as
  `missing_artifact`) and dispatched to worker repair by the decision table. There is **no**
  `check_failed` failure class, and the check layer never repairs artifacts.
- `deterministic`/`sandbox`/`browser`/`static` evidence records factual results only; `verifier`
  records the semantic decision reference; neither may overwrite the other.
- All subagent results persist as handoffs; after context reclamation they can be restored from
  disk.

### 3. VerificationDecision, RouteDecision, and closed route mapping

```ts
interface VerificationDecision {
  verification_id: string;
  run_id: string;
  handoff_id: string;
  verdict: 'pass' | 'needs_fix' | 'reject' | 'unavailable';
  reasons: string[]; // for the decision maker, not user copy
  evidence_refs: string[];
  required_changes: string[];
  checked_at: string;
  verifier_profile: string;
}
```

```ts
interface RouteDecision {
  route: VerificationRoute;
  matched_rule_id:
    | 'R-NONE-01'
    | 'R-EXT-01'
    | 'R-SIMPLE-01'
    | 'R-COMPLEX-01'
    | 'R-COMPLEX-02'
    | 'R-COMPLEX-FC-01'
    | 'R-HUMAN-01';
  artifact_kind?: string;
  criterion_check_ids: string[];
  reason_codes: string[]; // closed RouteReasonCode values (ADR-0051 adds human_judgment, artifact_kind_not_verifiable, declared_human_checkpoint)
  mapping_version: string; // = ROUTE_MAPPING_VERSION ('2026-12-17.v1'; legacy '2026-12-16.v1' rows remain readable)
  human_checkpoint_required: boolean; // default false in legacy rows; must be true with >=1 reason for human_checkpoint
  human_checkpoint_reasons: string[]; // closed: declared_human_criteria | human_only_artifact_kind | declared_checkpoint
}
```

```ts
export const ROUTE_MAPPING_VERSION = '2026-12-17.v1';
```

`RouteDecision` is derived, validated, and persisted by the server from the structured brief and
the closed mapping table. Neither `main` nor a worker can bypass it with free-text claims.

| Rule ID | Structured, server-validated condition | Route | Examples (including boundaries) |
| :--- | :--- | :--- | :--- |
| `R-NONE-01` | No deliverable and no external commitment (even if acceptance-criteria text exists) | `none` (no verifier) | Chat, Q&A, pure reminder, artifact-less lightweight action |
| `R-EXT-01` | Structured `external_commitment=true` | `external_commitment` | Email/message to a client, publishing a page, submitting a form/booking, deliverable before payment; even a single file never enters `check_only` |
| `R-SIMPLE-01` | Exactly 1 artifact; artifact kind in closed `CHECK_ONLY_ARTIFACT_KINDS`; every acceptance criterion is an allowed structured `check_id` predicate from ADR-0042; no free-text/semantic criterion; no external commitment | `check_only` (no verifier) | One self-contained static HTML page whose criteria are only file-exists, syntax/static CSP passes, renderable — no aesthetics/interaction/content semantics; one provided text converted to Markdown/text checked for existence/non-empty/encoding/links; one CSV→JSON conversion checked for parse/schema/fields/value ranges |
| `R-COMPLEX-01` | Deliverable exists with a free-text/semantic criterion, open-ended quality requirement, interactive semantics, or user-intent alignment (including natural-language criteria that are intentionally semantic, not malformed structured predicates) | `check_plus_verifier` | Industry report or creative copy requiring "professional, concise, on-brand"; interactive to-do web app (single HTML artifact); data analysis with conclusions/recommendations; single file requiring "content accurate / copy appropriate / flow usable" |
| `R-COMPLEX-02` | Multiple artifacts, cross-artifact consistency, external fact checking, dynamic content, or a **known/declared** artifact kind outside the `check_only` whitelist | `check_plus_verifier` | Report + chart + summary with numbers that must agree; research requiring external fact verification and citations; multi-file app/code changes; known non-whitelisted kind such as `code_patch` |
| `R-COMPLEX-FC-01` | Structured brief defect that prevents route proof: missing required field, **unknown/undeclared** artifact kind, incomplete artifact manifest, or a criterion declared as a structured check predicate whose `check_id` is missing/invalid/not in the closed catalog | `check_plus_verifier` (fail-closed) | Artifact kind undeclared in the ADR catalog; a declared structured criterion references an unknown/invalid `check_id`; missing required brief field or incomplete artifact manifest |
| `R-HUMAN-01` (ADR-0051) | Structured human signal (`human_judgment_criteria`, required `human_checkpoints`, or a human-only artifact kind `image_*`/`pdf_document`/`audio_file`/`video_file`) with no remaining machine semantic/flags complexity, OR all artifacts human-only with no complex flags | `human_checkpoint` (deterministic floor → human delivery checkpoint; no verifier); complex routes with a human signal stay `check_plus_verifier` + `human_checkpoint_required=true` | Aesthetic/choice criteria declared in `human_judgment_criteria`; a declared required `human_checkpoints` gate; an image/PDF/audio/video deliverable even with no structured criteria |

Rule evaluation order is fixed so `matched_rule_id` is unique and deterministic (first match wins):
1. `R-EXT-01` when structured `external_commitment=true`;
2. `R-NONE-01` when there is no deliverable and no external commitment;
3. `R-SIMPLE-01` when every simple-deliverable condition holds;
4. `R-COMPLEX-FC-01` if any required structured field is missing, the artifact kind is
   unknown/undeclared, the manifest is incomplete, or a declared structured check criterion has a
   missing/invalid/unknown `check_id` (structured brief defect);
5. `R-HUMAN-01` (ADR-0051) when a structured human signal exists and no machine semantic/flags
   complexity remains (declared human criteria/checkpoint with no complex flags and empty
   semantic criteria, or all artifacts human-only with no complex flags);
6. `R-COMPLEX-02` if there are multiple artifacts, cross-artifact consistency requirements,
   external fact checking, dynamic content, or a known/declared artifact kind outside the
   `check_only` whitelist (any human signal is added as `human_checkpoint_required=true`);
7. `R-COMPLEX-01` otherwise (single artifact with free-text/semantic/accuracy/interaction/
   user-intent criteria; natural-language semantic criteria belong here, not in
   `R-COMPLEX-FC-01`; a declared human signal with semantic criteria stays here with
   `human_checkpoint_required=true`).

Server validation rules (hard, not prompt conventions):

- `check_only` requires artifact count = 1; every criterion carries an allowed `check_id`
  structured predicate. Any multiple artifacts, semantic/free-text criterion (→ `R-COMPLEX-01`),
  known/declared artifact kind outside the whitelist (→ `R-COMPLEX-02`), missing field/unknown
  kind/incomplete manifest/declared structured criterion with invalid or missing `check_id`
  (→ `R-COMPLEX-FC-01`), or external commitment (→ `R-EXT-01`) upgrades the route to
  `check_plus_verifier` / `external_commitment`.
- `main` must fill the structured brief truthfully; the server re-derives and cross-checks the
  route; any mismatch takes the **stricter** side. `external_commitment` is never `check_only`.
- Boundary decisions are frozen: single file + semantic/aesthetic/accuracy requirement = complex;
  multiple artifacts even if all are format conversions = complex (expansion only via ADR); small
  artifact with external send/publish/submit = `external_commitment`; no artifact / chat / reminder
  = `none`.
- Artifact-kind whitelist and `check_id` mapping live only in ADR-0042's closed table; every new
  entry requires simple/complex examples and regression tests.

**Misclassification observation and mapping evolution (7-day window, ADR-only expansion):**

- From the first release, continuously record route metrics for 7 days: `RouteDecision` is
  persisted with `matched_rule_id`/`reason_codes`/`mapping_version`; count complex-route volume per
  rule/reason/version; track the `R-COMPLEX-FC-01` share separately; track delivery latency and
  cost for simple vs complex paths and main-Agent/verifier token usage.
- Weekly read-only sample review of `check_plus_verifier` deliveries (at least 20; if fewer than 20,
  review all), checking whether they are misclassified complex ("single artifact, no external
  commitment, criteria actually fully map to closed `check_id`s"); record misclassified
  count/sample count.
- **Initial threshold frozen in this ADR:** if the confirmed complex-misclassification rate
  (confirmed misclassified / reviewed sample) in the 7-day window exceeds **20%**, an ADR must be
  proposed to evaluate expanding the route mapping table or artifact-kind whitelist; any
  `reason_code` confirmed stably simplifiable may also trigger an earlier ADR. Expansion must add
  examples, `check_id` mappings, and regression tests, and bump `mapping_version`. Runtime table
  tuning, model overrides, or putting semantic requirements into checks to reduce latency are
  forbidden; no complex route may be silently downgraded to simple without a new ADR.

### 4. Frozen numeric limits and caps

All numbers below are fixed contract values. Implementations must use constants/config schema with
tests; "bounded/appropriate/as needed" is not acceptable.

| Constant | Value | Semantics |
| :--- | :--- | :--- |
| `MAX_SUBAGENT_DEPTH` | `2` | `main`=0; `main` children=1; coordinator children=2; spawning beyond depth 2 rejected |
| `MAX_AUTO_ACCEPTANCE_RETRIES` | `2` | Automatic repair retries after the initial attempt for `deliverable_defect`/`missing_artifact`; `retry.attempt` starts at `0`; `retry.max_attempts=2`; cumulative task-level across coordinator workers and persisted |
| `MAX_RETRY_COST_USD` | `0.50` | Maximum cumulative auto-retry cost per task; also never exceeds the run's `max_cost_usd`; persisted across restarts |
| `WORKER_FAILURE_RETRY_MAX` | `1` | Silent retry once for `worker_failed` (worker execution/tool/source failure) before degrading/failing; separate counter from acceptance repair retries and persisted; does **not** apply to `missing_artifact` (handled by the repair path) |
| `VERIFIER_TIMEOUT_MS` | `90_000` | Hard timeout for one verifier subagent run |
| `VERIFIER_MAX_TOOL_CALLS` | `12` | Maximum read-only tool calls per verifier run |
| `VERIFIER_MAX_OUTPUT_TOKENS` | `1200` | Maximum verifier output tokens |
| `MAIN_SIMPLE_PRESENTATION_TIMEOUT_MS` | `30_000` | Hard timeout for the single main presentation turn on `check_only` |
| `MAIN_SIMPLE_PRESENTATION_MAX_OUTPUT_TOKENS` | `300` | Output-token cap for the single main presentation turn on `check_only` |
| `MAIN_ACCEPTANCE_TIMEOUT_MS` | `60_000` | Hard timeout for the single combined acceptance/presentation turn on complex/external paths |
| `MAIN_ACCEPTANCE_MAX_OUTPUT_TOKENS` | `600` | Output-token cap for the combined acceptance/presentation turn on complex/external paths |
| `WORKER_HEARTBEAT_INTERVAL_MS` | `30_000` | Worker heartbeat write interval |
| `WORKER_STALL_TIMEOUT_MS` | `120_000` | Stall detection threshold before the dispatcher may close a stuck child and continue with its persisted state |
| `ROUTE_MAPPING_VERSION` | `'2026-12-17.v1'` | Current route mapping version (ADR-0051 adds `R-HUMAN-01`/`human_checkpoint`/human flags; legacy `'2026-12-16.v1'` rows stay readable); bumped only by an ADR mapping expansion |
| Restart recovery scan | immediate on startup | On startup immediately scan unfinished runs; mark unfinished runs `interrupted`, retain persisted artifacts/handoff, let `main` resume with completed state or redo (never restore old behavior paths) |
| Legacy data compatibility window | release N → N+1 | Release N: read-only adapter for old data shapes; N+1: delete all old adapters, old field reads, old compat tests after backfill/archive; any extension requires a new ADR |

Retained existing limits: run `max_rounds` default 12, `timeout_ms` default 60m, `max_cost_usd`,
incident circuit breaker `max_reopens = 3` remain enforced (ADR-0017/0024). `MAX_RETRY_COST_USD` and
`MAX_AUTO_ACCEPTANCE_RETRIES` are task/subtree-level, persisted in durable state, and every
automatic retry carries an idempotency key so outbound/payment/irreversible actions are never
repeated. Coordinator and main Agent share these caps.

### 5. Failure decision table

Failure is classified structurally (never guessed from natural language). The dispatcher (`main`
for direct tasks, `coordinator` for its workers) decides; a rejection is not a terminal failure.

| Failure class | Dispatcher action | User sees |
| :--- | :--- | :--- |
| `deliverable_defect` / `missing_artifact` (artifact defective or expected artifact missing: deterministic check failed, wrong content, broken link, wrong format, or expected file absent after a worker attempt) | Dispatch worker repair (prefer resuming the original worker with context; if reclaimed, a new worker receives the check/verification feedback). Rerun deterministic checks, then re-verify. Auto-retry cap `MAX_AUTO_ACCEPTANCE_RETRIES = 2`, cost cap `MAX_RETRY_COST_USD = 0.50` (and `<= run.max_cost_usd`), idempotency keys per retry. | Nothing; final qualified delivery. Explain only after retry caps are exceeded. |
| `worker_failed` (worker execution failure: tool failure, source unreachable) | Silent retry once (`WORKER_FAILURE_RETRY_MAX = 1`) or change approach (different source, degraded delivery); if still failed, state honestly + next step. | One plain-language sentence, no internal error codes. |
| `needs_user_decision` (missing information, choice needed, irreversible risk) | Stop; `main` presents a card/question; continue after the user's decision. | One card or one question. |
| `approval_required` | Stop; `main` presents the out-of-band approval slip; resume only after authenticated decision. | One approval slip; never auto-approve. |
| `verifier_unavailable` (verifier model down, quota insufficient, timeout) | Explicitly tell the user verification is unavailable and ask whether to accept the risk or retry later; **never auto-pass**. | Explicit notice; no silent exemption. |
| `billing_quota` (worker or verifier out of balance/quota) | Pause the involved subagent, persist task brief/completed steps/artifact locations/retry & cost state; `main` tells the user quota is insufficient and can continue after recharge; after recharge `main` sends a resume instruction or dispatches a new worker with the persisted state. | One sentence + one-click continue after recharge. |
| `transient_provider` (rate limit, timeout, failoverable provider error) | Gateway fails over to candidate routes; malformed output is blocked at the projection boundary and never enters business text. | Nothing (unless retries are exhausted). |

- A failed deterministic check maps to `deliverable_defect`/`missing_artifact`; the check layer
  only reports and never repairs, retries, or suppresses.
- A browser that actually runs and reports errors → check `failed` (not a static fallback). No
  browser sidecar/CDP → ADR-0037 static floor with explicit warning. A thrown verification error
  fails closed. A check `unavailable` is never silently treated as pass; without a permitted
  fallback it is treated as verification unavailable / needs user decision.
- In coordinator tasks, the coordinator applies this table to its workers (retry count and cost
  accumulate at the task level under the same caps); `main` does not per-worker verify. If the
  coordinator's verifier is unavailable, the coordinator must report `verifier_unavailable`, and
  `main` explicitly tells the user — no auto-pass.
- Every automatic retry uses idempotency keys; retry counts, cumulative cost, and timeouts are
  written to persistent state, never only in model context.

### 6. Main-Agent acceptance/presentation turn and removals

- **`check_only` path:** deterministic check passes → `main` directly delivers in a **single
  presentation turn**. No verifier call. Timeout `MAIN_SIMPLE_PRESENTATION_TIMEOUT_MS = 30_000`,
  output cap `MAIN_SIMPLE_PRESENTATION_MAX_OUTPUT_TOKENS = 300`.
- **Complex / external path:** verifier returns → `main` performs **one controlled
  acceptance/presentation turn** that reads the structured handoff, `VerificationDecision`, and
  safe artifact metadata, may use read-only tools to check artifacts/links/ledger, outputs an
  `AcceptanceDecision`, and presents. Decision and presentation are not split into two extra model
  calls. Timeout `MAIN_ACCEPTANCE_TIMEOUT_MS = 60_000`, output cap
  `MAIN_ACCEPTANCE_MAX_OUTPUT_TOKENS = 600`.
- `AcceptanceDecision` freezes the action union:
  `deliver | repair | retry | degrade | ask_user | pause_billing | report_verifier_unavailable`,
  persisted with `run_id`/`handoff_id`/`verification_id?`/bounded attempt & cost counters and a
  runtime-owned safe summary key.
- **Presentation boundary:** inputs are the structured decision + `presentation_context` +
  verified artifact metadata/ledger/cards; never the worker's raw report or free-text summary as
  user copy. Delivery cards/attachments come from the ledger/manifest, never invented by the
  model. Recoverable failures are retried/repaired/degraded first; the user sees only the final
  result or one plain-language sentence. On large tasks `main` receives only the coordinator's
  one-page summary and does not read each worker's raw text.
- **Removal/retirement (Phase 1 and Phase 2):**
  - **Phase 1 (with ADR-0040):** `present_media`/message/card emission tools exist only in the
    `main` profile; worker, verifier, and coordinator lose all presentation/card capabilities
    structurally.
  - **Phase 2:** delete `composeAiloraRunReply` / `composeAiloraSuccessReply` /
    `composeAiloraFailureReply` free-text rewriter paths from the main path and replace with the
    acceptance/presentation flow above.
  - **(Phase 2)** `composeAiloraFailureReply` is removed; failure voice is generated from the main
    Agent's decision result.
  - **(Phase 2)** `sop.reminder.deliver` no longer writes messages directly; it produces an
    internal reminder candidate/handoff → `main` sole presentation exit. Explicit reminders
    remain exempt from silence/budget policies, still pass through the main exit and
    audit/dedupe, and never trigger a verifier.
  - **(Phase 2)** `containsInternalFailureLeak` is demoted from primary defense to a **last-resort
    fail-closed guard** on final output only; its vocabulary list is not expanded. A new leak
    means the upstream handoff/presentation boundary failed: fix the boundary with a regression
    test. A temporary backstop must record technical debt and a deletion condition.

### 7. Action receipts and dual-mode streaming for direct turns

```ts
interface ActionReceipt {
  receipt_id: string; // runtime-generated, cannot be forged by the model
  turn_id: string;
  thread_id: string;
  tool_name: string;
  tool_call_id: string;
  status: 'ok' | 'failed' | 'awaiting_approval';
  effect_kind:
    | 'preference_updated'
    | 'companion_renamed'
    | 'memory_tidied'
    | 'personality_proposed'
    | 'commitment_set'
    | 'watch_updated'
    | 'task_delegated'
    | 'run_reply_ready'
    | 'other';
  target_ref?: string; // controlled target reference, projected to human language by the UI
  safe_summary_key: string; // runtime-owned safe summary key/copy, never invented by the model
  run_id?: string;
  created_at: string;
}

interface MainTurnResponse {
  reply_text: string; // non-action conversational content
  action_claims: Array<{
    receipt_id: string;
    claim_kind: ActionReceipt['effect_kind'];
  }>;
  // Structured presentation blocks (cards/attachments) are generated by runtime from receipts/ledger
}
```

Runtime rules:

1. A `receipt_id` must belong to this turn, exist, and match the claimed status; `failed` or
   `awaiting_approval` can never support a success claim.
2. Without a receipt, no action assertion may be generated. User-visible action confirmations
   (`已记住` / `已设好` / `已安排`) are rendered by the runtime from `safe_summary_key`, not
   invented as free text by the model.
3. Enforce via generation constraint + schema validation; never post-hoc Chinese sentence-pattern
   regex guessing.
4. **Two streaming states, never `chat.delta.replace`:**
   - **Pure chat / no side-effect tool turn:** `reply_text` streams with **zero buffering**, not
     waiting for the full envelope or all validation, adding no first-token latency. Before
     streaming it passes only the single projection boundary (§8); no full-buffer gate. Because
     the wire contract has no retraction (`chat.delta.replace` is removed), if the final
     validated reply later differs from what was already streamed, the runtime reconciles by
     appending only the reconciled suffix after the longest suffix/prefix overlap (or a new
     paragraph carrying the validated correction/fallback) and persists exactly what the user
     saw; it never silently rewrites the streamed prefix.
   - **Action turn (side-effect tool invoked):** `reply_text` may stream; `action_claims` and the
     action-confirmation segment are buffered until the tool result returns and the receipt
     passes validation, then rendered. The confirmation sentence is generated by runtime from
     `safe_summary_key`/structured receipt; model free text cannot assert execution results. Tool
     failure or `awaiting_approval` renders the failure/pending state and no success assertion.
   - Pure chat vs action turn is distinguished by the runtime event of whether a side-effect tool
     was actually called, never by user sentence/intent regex.
5. The generation protocol (system prompt + structured output schema) instructs the model to
   keep `reply_text` conversational and forbids asserting execution results in free text. This
   is a prompt-level soft guarantee for the wording itself: runtime validation stays strictly
   structural (JSON schema + receipt-reference ownership/status invariants) and does not
   sentence-regex-scan `reply_text` for unbacked claims. A free-text assertion without a
   matching receipt neither changes `action_claims` nor triggers any runtime confirmation,
   card, or side effect; confirmations are rendered exclusively from runtime receipts.
   Structural/schema/receipt-reference violations still get one structured retry, then a
   runtime safe fallback.
6. **Delete** `turn-validator.ts`'s `CLAIM_PATTERNS` table entirely; keep only receipt-reference
   invariants such as `assertReceiptRefs` (existence, turn ownership, status match, unforgeable).
   Delete `findUnbackedCompletionClaims` semantic attribution and `repairUnbackedClaims`
   regex-driven natural-language repair (Phase 3); no renamed "sentence guesser" may replace them.

### 8. Single text-projection boundary

- **One authoritative boundary:** provider adaptation/gateway parses model output into typed
  content parts/text; all control markup (DSML, raw special tokens, malformed tool-call XML,
  `<summary>` wrappers, etc.) is handled there. Business layers stop maintaining their own
  `stripModelControlMarkup` calls.
- Phase 4 adds a single projection module in `llm/` (evolving `llm/text-hygiene.ts` into
  `llm/projection.ts`) covering four paths:
  - **Stream:** single streaming filter handling chunk boundaries, UTF-16 surrogates, replacement
    characters, control markup.
  - **Generate:** unified projection before `generateText` returns.
  - **Persist/Read:** message writes and reads go through the same canonical projection; legacy
    records are cleaned by the version-N read-only adapter (§11), not re-sanitized per route or
    component.
- Remove/converge scattered model-control-markup sanitization in `builtin-sops.ts`,
  `builtin-tools.ts`, `builtin-agent.ts`, `agent-core.ts`, `reply-hygiene.ts`, and `app.ts`.
  Timestamp-format stripping and other display formatting may remain as separate non-security
  display formatters.
- Untrusted external content (web pages, email, files, third-party tool output) keeps its
  untrusted-delimiter boundary at prompt entry; that is separate from model-control-markup
  projection and is also handled only at the boundary.
- `containsInternalFailureLeak` stays only as the §6 last-resort fail-closed guard; new words are
  not added. A new leak is an upstream boundary defect → fix boundary + regression test.

### 9. Lifecycle, steering, and unexpected recovery

```text
Dispatch (brief + read-only memory copy + verification route)
  → Execute (accepts supplementary steering)
  → Produce structured handoff (persisted)
  → Deterministic check (hard gate; failure → repair decision table)
  → Apply needsVerifier predicate → dispatch verifier only for check_plus_verifier / external_commitment
  → Dispatcher decision (deliver / repair retry / degrade / escalate user / verifier-unavailable notice)
  → Reclaim subagent context (artifacts + handoff retained)
```

- Direct tasks: dispatcher = `main`. Large tasks: coordinator dispatches verifier and decides
  worker repair/retry; `main` receives the one-page summary and delivers. Reclamation destroys
  context but retains brief, manifest, handoff, verification records, artifact locations, retry
  and cost counters on disk; resume relies only on persisted state + resume instruction.

| Unexpected stop | Detection | Handling | User sees |
| :--- | :--- | :--- | :--- |
| Model out of balance/quota | provider error classification (reuse/extend Chinese balance/arrears detection) | Pause subagent, persist state; `main` says quota is insufficient; after recharge `main` sends resume instruction or dispatches a new worker with state | One sentence + one-click continue after recharge |
| System restart / process crash | Startup scan of unfinished Runs (immediate) | Mark unfinished Run `interrupted`; `main` decides resume with completed state or redo; persisted artifacts are not lost | Nothing, or one line "the service restarted, continuing" |
| Subagent stalled/timeout | Heartbeat / timeout thresholds (`WORKER_HEARTBEAT_INTERVAL_MS`, `WORKER_STALL_TIMEOUT_MS`) | `main` closes the stalled child and dispatches a new worker with persisted state; never waits forever | Nothing unless limits exceeded, then explain |
| User redirects/cancels mid-task | User message | `main` sends supplementary/stop instruction; completed initial work retained; cancel never deletes persisted artifacts (deletion goes through approval) | Immediate response, without waiting for the worker |
| Provider rate limit / malformed format | gateway classification / failover | Switch candidate route; malformed output blocked at projection boundary and never enters business text | Nothing |
| Verifier unavailable | verifier timeout/model error/quota | Mark `verifier_unavailable`; no auto-pass; `main` explicitly tells the user and asks to accept risk or retry later | Explicit notice, no silent exemption |

- **Persistent state required for every subagent:** brief (goal, constraints, acceptance criteria,
  verification route), completed steps and artifact locations (manifest), current step and
  unresolved items, retry counter/cumulative cost/idempotency keys, resume token/checkpoint refs.
- **Silent reclamation boundary:** may silently reclaim when task completed and verified, user
  cancelled, or stall/timeout already re-dispatched with state. Must not silently reclaim billing
  pause (tell user), verifier unavailable (ask user), or needs-user-decision block (present slip).
  Reclamation never deletes artifacts or handoffs.
- **Steering:** supplementary/corrective instruction is appended, not a restart; completed work is
  not redone unless the supplement overturns it. A new topic opens a new line/thread while the
  old task continues. Cancel sends a stop instruction. In coordinator tasks, `main` sends
  supplements through the coordinator, which forwards to the relevant worker; `main` never bypasses
  the coordinator to operate its workers individually.

### 10. User-visible progress and companion states

States are driven by runtime from task/verification/decision events; they are system presentation
chrome, not subagent copy (ADR-0040). State keys map to existing avatar/presence states; no new
engineering copy is introduced.

| Stage/event | State | User sees | Prohibited |
| :--- | :--- | :--- | :--- |
| User sends task / worker dispatched | `working` | Quietly working | No subagent names, tool names, run ids, engineering terms |
| Deterministic check or verifier running | `checking` | Checking | No check names/tools/failure codes |
| Repair, retry, approach change | `working` | Still working; failure not exposed | No flashing "failed/retrying/attempt N" |
| Waiting for user decision/approval | `awaiting_user` | Question or approval slip | Never pretend still auto-executing |
| Billing pause, verifier unavailable, user action needed | `needs_attention` | Main Agent explicit text + required user action | Never silent, never pretend working/completed |
| Delivery complete / cancel / reclaim / normal chat | `idle` | Normal companionship; main Agent delivers cards/attachments | No residual "checking" |

- State transitions are debounced to avoid flicker (very short checks may be coalesced), but must
  never fake or skip verification events. Motion follows the design system and
  `prefers-reduced-motion`.
- Billing pause and verifier unavailable must enter `needs_attention` and be explicitly stated by
  `main`; never only in background logs.
- During repair/retry the user only sees `working`, never failure/retry counts; only exceeding the
  retry cap is explained by `main`.
- E2E must assert state changes follow task events, retries never flash failure, and subagents
  emit zero direct user bubbles/cards.

### 11. Legacy data compatibility window (N → N+1)

- **Behavior paths are not compatible:** the new protocol is the only write and execution path.
  New Runs are forbidden from falling back to the legacy `composeAiloraRunReply`,
  `turn-validator`, legacy sanitizers, or legacy SOP direct-send path; there is no "legacy
  protocol switch". Legacy patch paths are deleted in Phase 2/3 without waiting for the
  compatibility window.
- **Only old data shapes are compatible:** old `run_handoffs`, old messages, and old board payloads
  may only be read through a **read-only adapter** during the new protocol's first release
  (version N). Old writes are disabled in the same release; no dual-write.
- **Compatibility window is one release cycle (release N → N+1):**
  - Version N: read-only adapter only; legacy backfill/archive scripts ship with the release; all
    new Runs use the new protocol.
  - Version N+1: delete all legacy read adapters, legacy field reads, legacy compatibility tests,
    and legacy projection branches; finish data backfill/archive; deletion items are listed in the
    Phase 5 deletion ledger and enforced by a release gate checking no code references them.
- Any compatibility retention beyond N+1 requires a new ADR stating the reason, covered data, and
  the release where it must be deleted. No open-ended compatibility layer.
- **Unfinished legacy-protocol Runs during upgrade:** uniformly mark `interrupted`, retain
  artifacts and existing handoffs for `main` read-only reference; `main` explains to the user
  under the new protocol and decides resume/redo; legacy behavior paths are not restored.
- Display compatibility for old messages is not behavior compatibility: new protocol flows must
  never fall back to the legacy presenter/validator/SOP direct-send because an old row lacks new
  fields.

### 12. Deletion ledger by phase

Every phase delivery report must list deleted files/rules/lines; anything not deleted must state a
non-regression reason.

| Current module/file | Target replacement | Deletion/retirement |
| :--- | :--- | :--- |
| `interaction/run-feedback.ts` | `interaction/acceptance-presentation.ts` (main acceptance decision/presentation); `check_only` direct delivery; complex/external verifier → single acceptance/presentation turn | Free-text rewriters `composeAiloraRunReply` / `composeAiloraSuccessReply` / `composeAiloraFailureReply` (Phase 2); `containsInternalFailureLeak` demoted to last-resort guard (Phase 2) |
| `interaction/turn-validator.ts` | `interaction/receipt-invariants.ts` + structured turn response validation | `CLAIM_PATTERNS` Chinese sentence table, `findUnbackedCompletionClaims`, `repairUnbackedClaims` regex repair (Phase 3); no renamed guesser |
| `interaction/main-turn-router.ts` | ActionReceipt wiring; dual-mode streaming (pure chat zero-buffer; action turn buffers claims/confirmation after receipt validation); never `replace` | Universal buffering of first token for all chat (Phase 3); sentence-based claim check/repair (Phase 3) |
| `interaction/reply-hygiene.ts` | Converged into single canonical message projection; timestamp format stays as UI display formatter | Repeated control-markup sanitize calls (Phase 4) |
| `llm/text-hygiene.ts` | Evolve into `llm/projection.ts` single projection boundary (stream/generate/store/read) | Scattered business-layer `stripModelControlMarkup` call sites (Phase 4) |
| `watch/` (`WatchObserver.inspectAcceptance`) | Retain deterministic acceptance hard gate per ADR-0042: fact-only, report-only; runs before verifier; failures go to decision table | Semantic/LLM quality judgment and patch-style repair logic in check (Phase 2); new checks require ADR-0042 |
| `main.ts` (`onBeforePostRunReply`) | handoff → deterministic check → `needsVerifier` route → verifier (complex/external) → main acceptance/presentation; reminders via main exit | Direct `composeAiloraRunReply` user-result path (Phase 2) |
| `orchestrator/built-in-sops.ts` | Worker structured handoff; reminder SOP creates internal candidate/handoff; failure classes route to main | Direct summary posting / direct reminder message posting (Phase 2) |
| `worker/builtin-tools.ts` / `builtin-agent.ts` | Role profiles `main`/`coordinator`/`worker`/`verifier`; worker loses `spawn_subagent`, memory writes, presentation; verifier read-only; coordinator dispatches worker/verifier | Worker subagent dispatch (Phase 1), worker memory/preference writes (Phase 1), worker presentation tool removal (Phase 1), scattered summary sanitize (Phase 4) |
| `orchestrator/` (run, pool, checkpoint, scheduler) | Depth cap 2; coordinator/verifier roles/lifecycle; server-validated `VerificationRoute`/`RouteDecision`; coordinator acceptance flow; state persistence/recovery scan; retry/cost counters; billing pause/resume; visible progress events | Unbounded subagent dispatch (Phase 1); vague runtime defaults and worker self-declared routing (Phase 2); visible progress events (Phase 5) |
| `steward/` / Attention / WATCH | Remain system maintenance: write state/candidates/audit only; no direct user messages; no commanding subagents; read-only observation without user copy | Any steward/worker direct-write user message path (Phase 1 structural, Phase 2 SOP reminder migration); semantic/repair logic in WATCH (Phase 2) |
| DB/schema | Add/extend `subagent_handoffs` (or extend `run_handoffs`), `verification_decisions`, `action_receipts`, route/recovery state fields; forward migration ADR | Free-text handoff as sole source of truth; old behavior dual-write/fallback (Phase 2/3) |
| `packages/protocol` | New schemas: `SubagentHandoff`, `VerificationDecision`, `RouteDecision`, `ActionReceipt`, `MainTurnResponse`, `VerificationRoute`, check catalog/status, failure class, role/profile tool constraints, visible state events | Old models treating internal errors/natural-language completion claims as ordinary fields (Phase 1–3) |
| Legacy read adapters (messages/`run_handoffs`/boards) | Version N: read-only projection of old shapes; backfill/archive completed | Version N+1: delete adapters, old field reads, old compatibility tests (Phase 5, release-gated) |

### 13. Verification and E2E matrix

Each phase runs the full gate (`pnpm build`, `typecheck`, `lint`, `test`, `verify`, `eval`,
`e2e:smoke`, real-model `e2e:agent` when credentials exist) and reports behavior changes and
deletions. Test counts may decrease; invariant coverage takes precedence. Independent review of a
phase uses a fresh ordinary review subagent; if no independent reviewer is available, the phase
stops and asks the user explicitly — blockers are never auto-waived (see also ADR-0040/0042
verification sections).

| Category | Mandatory scenarios | Assertions |
| :--- | :--- | :--- |
| Roles/depth | main→coordinator→worker; main→worker; worker tries to spawn; worker calls presentation tool; coordinator dispatches verifier | Depth >2 rejected; zero non-main user messages; verifier has no write/external tools; coordinator can only dispatch worker/verifier, cannot present |
| Coordinator acceptance ownership | Large task with 3+ workers including check failure and repair; coordinator dispatches verifier and retries | Main does not individually accept workers; coordinator consumes retry cap with idempotency keys; main finally delivers/rejects; verifier unavailable is reported by coordinator and told by main |
| Deterministic checks | Web syntax/static fail; real browser error; no-browser static fallback; empty doc/broken link; data schema/range error; check reports only | Check failure → `deliverable_defect`/`missing_artifact` → worker repair → rerun; check never alters artifacts/calls LLM/judges semantics; no sidecar returns warning; real browser error fails; check `unavailable` not silently pass; **verifier cannot override failed check**; **check runs before verifier** |
| Graded verification & route examples | Simple static HTML/text/data with all criteria mapped to check_ids; complex single-file semantics/aesthetics/interactive app/report; multi-artifact/cross-artifact/external facts; external commitment even single file; no deliverable; unknown kind/missing field/declared check_id invalid | Simple `check_only`: 0 verifier calls + single main presentation turn; complex/external: verifier + single main turn; no-deliverable/chat/reminder no verifier; free-text/semantic and multi/unknown fail closed to complex; server generates/validates `RouteDecision`; `external_commitment` never `check_only` |
| Route observation/evolution | 7-day misclassification sample >20%; sample review; ADR expansion; runtime model override/auto-tune attempt | `RouteDecision` persisted/queryable by rule/reason/version; >20% triggers ADR expansion evaluation; expansion adds examples/check_ids/regression tests and bumps `mapping_version`; no ADR = no downgrade, no runtime tuning, no model override |
| Delivery acceptance | Bad content, broken link, missing file, check fail, repair success, retry exceeded | Bad → repair → re-verify → deliver; user sees final result only; explain only past cap; ≤2 retries/cost/idempotency correct; simple/complex budgets enforced |
| Verifier unavailable | Verifier timeout / model quota | `unavailable`; main explicitly asks user; zero auto delivery/auto-pass |
| Failure recovery | Provider out of balance; restart/crash; stalled worker; user redirect/cancel; rate limit/malformed output | State persisted/restorable; artifacts retained; billing explained & resumable; cancel keeps artifacts; malformed blocked at projection boundary |
| Direct-turn receipts & streaming | Pure chat; memory write success/fail; reminder set success/fail; task delegation success/fail; tool-less claim | Pure chat first delta zero-buffer streaming; action turn `reply_text` may stream but claims/confirmation render after receipt validation; no receipt ⇒ no action claim; failed tool shows no success; no false positive on chat/Q&A; no `replace` flash |
| Visible progress | Worker running; deterministic check; verifier; repair/retry; approval wait; billing pause; verifier unavailable; complete/cancel | `working`→`checking`→(retry stays `working`, no failure flash)→`awaiting_user`/`needs_attention`→`idle`; runtime-event-driven, not subagent copy; desktop + mobile screenshot visual acceptance |
| Text projection | DSML/raw token/XML injection at generate/stream/store/read; external prompt injection | All blocked at single projection boundary; verifier not led by artifact instructions; user bubbles free of internal words |
| Reminders/proactive | Explicit reminder; recurring; background candidate; steeped state | No verifier; only main exit; audit/dedupe/budget policies correct |
| Compat/retirement | Old `run_handoffs`/messages/boards read in release N; new Runs; N+1 deletion gate; upgraded unfinished legacy Runs | Version N read-only adapter reads old data with no behavior fallback; new Runs use new protocol; version N+1 code has zero adapter references; legacy unfinished Runs marked `interrupted`, artifacts retained, handled by main via new protocol |
| Real-model E2E | A01–A17 updated/extended: graded verification, check repair, coordinator acceptance, verifier unavailable, receipt streaming, recovery, role overreach, progress states | 0 console/page errors; **0 subagent direct messages/bubbles**; **nested dispatch/depth>1 rejected** (amended by ADR-0047); **verifier unavailable never auto-passes**; **failed check never overridden**; prompt-cache floors hold; screenshots visually inspected |

### 14. Consequences

- Every deliverable follows one traceable flow: structured handoff → deterministic facts check →
  graded semantic verification only when needed → single main acceptance/presentation turn. Simple
  deliverables skip the verifier and pay one short presentation turn; complex deliverables are
  semantically checked under hard timeout/token caps.
- Failures return to the responsible dispatcher first; users see repaired final work or one plain
  sentence, except explicit approval/decision cards, billing pauses, and verifier-unavailable
  notices.
- The legacy free-text presenter, Chinese sentence-pattern validator/repair, universal streaming
  buffer, and scattered markup sanitizers are replaced and deleted in scheduled phases rather than
  extended; the only compatibility allowed is a one-release read-only data adapter deleted at
  N+1 under a release gate.
- Route mapping is a frozen server-side table with a fail-closed default; initial over-classification
  is bounded and governed by 7-day metrics plus an ADR-only expansion process.


### 11. Revision 2026-12-17 — verifier boundary & human checkpoint route (ADR-0051)

- **Verifier boundary**: the verifier judges only objective content correctness,
  requirement/acceptance consistency, factual/numeric self-consistency, and delivery
  completeness. It never grades aesthetics, style preferences, visual taste, price/value, or
  willingness to spend; `human_judgment_criteria` is withheld from its prompt and verification
  packet, and duplicated human criteria are filtered out before dispatch.
- **Human checkpoint route**: `VerificationRoute` adds `'human_checkpoint'`, rule `R-HUMAN-01`
  with `human_checkpoint_required`/`human_checkpoint_reasons` on `RouteDecision`; structured
  brief fields `human_judgment_criteria` (≤24 × ≤500 chars) and `human_checkpoints` (≤8
  declarations with `id` matching a worker `checkpoint_key`) are passed through
  `buildVerificationBrief`/`delegate_worker`. Precedence becomes `R-EXT-01` → `R-NONE-01` →
  `R-SIMPLE-01` → `R-COMPLEX-FC-01` → `R-HUMAN-01` → `R-COMPLEX-02` → `R-COMPLEX-01`.
  Human signals are derived only from structured fields/kinds (never keywords); free-text
  criteria alone still route to `R-COMPLEX-01`. `R-HUMAN-01` runs zero verifier; complex/
  external routes with a human signal still run the verifier for objective criteria, then the
  human delivery checkpoint gates delivery.
- **Human delivery checkpoint**: after the deterministic floor (and any verifier pass) the
  pipeline suspends through the ADR-0050 checkpoint runtime (`kind:'delivery'` or declared
  checkpoint kind) with manifest/media evidence; approved → deliver with
  `{check_id:'human.checkpoint', kind:'human', status:'passed', evidence_ref:<checkpoint_id>}`
  in `acceptance_evidence` and `checkpoint_refs`; changes_requested → worker repair/regeneration
  then fresh checkpoint (does not consume automatic repair caps; bounded by run limits);
  rejected → cancel. A failed deterministic check can never reach the verifier or human gate.
- **AcceptanceEvidence**: `kind` adds `'human'`, restricted to `check_id:'human.checkpoint'`.
- **Mapping compatibility**: `RouteDecisionSchema` accepts both `'2026-12-16.v1'` (legacy rows)
  and `'2026-12-17.v1'` (new derivations); omitted human fields default to `false` / `[]`.
  `stricterVerificationRoute` ranks `none < check_only < check_plus_verifier < human_checkpoint
  < external_commitment` so reconciliation never downgrades a human route.

### Revision 2026-12-20 — ADR-0069 Phase 2 (app_bundle surface)

Routes, verifier boundary, human routing mapping, and `AcceptanceDecision` states are unchanged. Deliverables may now carry `presentation_surface='app_bundle'` (library/board records + `board_preview` blocks + worker deliverables). Deterministic web checks inspect verified stored-bundle manifests/blobs, and `web.browser_render_smoke` delegates to `BrowserSessionPort.verifyBundle` (managed browser route interception against a synthetic origin); real browser failures still fail closed and never upgrade to verified. Worker `finish.publish_boards[{bundle_dir}]` is the only bundle publish path; board publication stores `presentation_surface='app_bundle'`, `bundle_id`, `entry_path` and no inline HTML. Legacy `micro_card` behavior and routes are untouched.
