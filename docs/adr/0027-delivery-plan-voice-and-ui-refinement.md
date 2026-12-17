# ADR-0027 · Delivery Bubbles, Stable Planned Work, Shared Working Charter & Reading-Surface Refinements

> Follow-up: [ADR-0028](0028-living-plans-charter-v2-and-runtime-eval.md) supersedes the one-shot checklist restriction, revises the shared charter, quiets desktop hover actions, fixes the unavailable-shell root cause, and rebuilds the Promptfoo eval baseline for ADR-0021+.

- **Status**: Accepted (2026-12-15; plan/charter/hover details amended by ADR-0028)
- **Domains**: Interaction / Orchestrator / Worker / Watch / Protocol / Web UI
- **Related**: ADR-0021, ADR-0022, ADR-0024, ADR-0026
- **Schema changes**: None (no migration required)

## Context

Field testing of completed tasks exposed five connected defects:

1. A finished run's prose reply and its `delivery_group` were written into one assistant message, so cards crowded the reply bubble instead of standing as their own deliverable bubble.
2. The acceptance gate judged only the worker's closing summary (not the finished files), counted recovered approval-gated shell calls as terminal failures, and injected internal field names such as `"failed_steps"` into the failure text posted to the dialogue.
3. When the acceptance gate reopened a run, the worker replaced the original checklist with a new list derived from the failure note; old evidence lost its plan-step link, and the replacement list could jump directly to its last step. The checklist therefore showed unstarted early steps beside a failed final step instead of an honest step-by-step sequence.
4. Deliverables occasionally carried trailing meta notes such as a word-count parenthetical, and closing notes read like background reports rather than Ailora speaking. A short, domain-agnostic working charter was missing.
5. Request details clipped long forms (fixed frame lacked a real height), showed raw answer JSON and ambiguous three-timestamp labels, and desktop message actions overlapped bubble text.

## Decision

### 1. Prose and deliverable cards are separate chat bubbles

`postRunReplyToThread` writes at most two messages per completed run:

- a prose bubble containing only Ailora's closing note;
- a separate delivery bubble whose content is the `delivery_group` / `board_preview` blocks (plus the legacy `attachments` mirror for older clients).

When there is no prose, the delivery bubble stands alone. Reopened attempts may publish another copy of the same file; the delivery bubble keeps only the newest item per `(worker_label, title)`. Failed runs post a single natural-language failure note without deliverable cards (drafts remain in Collection/Footprint).

### 2. Acceptance reads the finished work, never internal fields

`WatchObserver.inspectAcceptance(runId, traceId, { deliverableExcerpts })` receives bounded excerpts of the actual deliverable files from the orchestrator. The semantic check reads those excerpts plus the closing note and criteria; it ignores recovered tool hiccups (`worker.shell` approval-gated failures that the worker worked around) and fails deterministically only when the closing summary is missing or a **plan step** is failed. Verdict reasons are sanitized before storage or display; internal keys such as `failed_steps` never reach user-facing text. User-facing failure summaries are phrased in Ailora's voice and keep technical detail in findings/events.

### 3. Living checklist per run (amended by ADR-0028)

- `update_plan` creates the checklist near the start with user-facing outcome steps (3–7 for simple work, up to 100 for complex/long projects) and keeps it living: full-list revision preserving ids, `add_steps`, `update_steps`, `remove_steps`, status updates, `complete_current`, and `advance_to` (which may jump to or reopen any step). At most one step is running; focusing another closes the previous running step as done.
- Evidence remains linked to preserved step ids; removed plan steps leave the append-only `run_steps` ledger untouched.
- An acceptance reopen keeps the current checklist and reopens its last done step (`reopenLastPlanStepForAcceptance`) so the retry continues from real progress.
- Terminal failure finalizes `running`/`blocked` steps as `failed` and unstarted `pending` steps as `skipped` (no dangling “待开始” after a run settles).
- Footprint renders the checklist as a connected todo rail with labels `待开始 / 正在做 / 已做好 / 等你点头 / 没做成 / 略过`, hides internal bookkeeping evidence (legacy `RESULT.md`, `worker.start/complete/finish`), and shows approval-gated tool attempts as amber “等你点头” rather than red failures.

### 4. One shared working charter (revised by ADR-0028)

`@ailora/protocol` exports `AILORA_WORKING_CHARTER`: seven compact, domain-agnostic principles shared by the conversational Turn contract and the built-in Worker prefix (real goal; output-only delivery; living plan; verify with the right instrument; smallest sufficient change; externalized state for long/scheduled work; truthful reporting). See ADR-0028 §3 for the exact rules and evidence basis.

Worker tool descriptions reinforce that `finish.summary` is a short natural note (not a report) and that deliverable files contain only the finished content.

### 5. Quiet reading surfaces

- **Request detail**: fixed-height dialog (`height: min(720px, 86dvh)`) with an internal quiet scroll area; long forms scroll reliably. The three ambiguous timestamp chips become one sentence timeline (`… 递出`, `… 前都可以回应`, `… 有了着落`, or `… 过了期限`). Questions show the chosen answer first with options folded under “看看当时还有哪些可选”; legacy answer objects render as readable text (`名字：小萝`, never raw JSON). Approvals show plain route chips and fold the exact action; proposal diffs render as readable add/remove lines.
- **Soft scroll**: shared `SoftScrollArea` hides native scrollbars and renders only a wordless, gently animated edge chevron when more content exists above/below (hidden under reduced motion). Used by slip card bodies and request detail.
- **Desktop bubble actions**: initially a bordered hover pill outside the matching bubble side; ADR-0028 replaces the visual treatment with borderless muted ghost icons that reveal only on bubble hover/focus after a 180ms settle delay (no row-wide hover trigger), still outside the bubble with a 44px invisible hit area, selection-hide, native right-click, and touch long-press preserved.

## Consequences

- Chat streams show a clean prose bubble followed by an independent deliverable bubble; older clients keep working through the attachments mirror.
- Acceptance reopen feedback is actionable against actual files, and failures never leak engineering fields into dialogue.
- Plans stay truthful and auditable; evidence remains linked to the original steps.
- Prompt payload grows by only a few dozen tokens (shared charter), with no config or schema migration.
