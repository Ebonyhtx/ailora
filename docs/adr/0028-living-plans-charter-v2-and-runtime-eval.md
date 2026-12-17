# ADR-0028 · Living Plans, Working Charter v2, Quiet Hover Actions, Shell Root-Cause Fix & Runtime-Contract Eval Baseline

- **Status**: Accepted (2026-12-15; shell clause amended by ADR-0029)
- **Domains**: Interaction / Worker / Watch / Orchestrator / Protocol / Web UI / Testing
- **Related**: ADR-0021, ADR-0022, ADR-0024, ADR-0026, ADR-0027
- **Schema changes**: None (no migration required)

## Context

Field review of ADR-0027 surfaced five follow-up defects:

1. **Why a writing task hit an approval failure.** The worker called `shell` to probe Python and later to count essay characters. On a default desk with no sandbox broker and no local-shell policy grant, the tool failed, and that failure was recorded as a `run_steps` failure linked to the checklist. The old main-agent brief also asked for a trailing word-count line, and `read` offered no deterministic text statistics, so the model reached for a shell script instead.
2. **One-shot plan lock was too rigid.** Real development and long-horizon projects change scope, uncover blockers, split steps, reorder work, and reopen finished items. Forbidding checklist revisions and restricting steps to 3–7 conflicted with how complex work is actually executed.
3. **The four-line charter was too narrow and under-sourced.** It came mostly from coding-agent heuristics and did not explicitly cover verification instruments, long/resumed/scheduled work, truthful failure reporting, or revising a stale plan. A clear account of its evidence base and limits was missing.
4. **Desktop message actions were too loud.** The visible hover trigger covered the full row (including blank space), and the floating pill had a border, background, shadow, and no reveal delay, so sweeping the cursor revealed buttons on unrelated bubbles.
5. **The original Promptfoo baseline was stale scaffolding** (referenced a non-existent prompt file and an unimplemented provider, and its Fast Path assertions predated ADR-0021). On 2026-12-17 (ADR-0054) Promptfoo was removed entirely and the 18 gates run in-process through `evals/run-evals.mjs` over `evals/local-harness.mjs`.

## Decision

### 1. Fix the shell failure at its source

- `read` returns whole-file deterministic `stats` (`chars`, `non_whitespace_chars`, `cjk_chars`, `words`, `lines`, `paragraphs`) so writing/editing tasks can verify length and paragraphs without shell scripts.
- When no sandbox broker exists, `shell` returns `{ ok: false, unavailable: true }` immediately **without** creating a `run_steps` row or a failed step. Approval fail-closed semantics are unchanged: no command runs without a broker. (ADR-0029 removes the earlier host local-shell fallback entirely; `shell` now executes only through `sandbox-broker`.)
- The Worker prompt forbids invoking `shell` for text inspection, character counting, formatting, or runtime probing, and tells the model to use `read.stats` after an unavailable result. The main-agent brief clarifies that `acceptance_criteria` are checks only and must never ask the worker to append word counts, self-scores, or process notes to the deliverable. Deliverable schema descriptions carry the same boundary.

### 2. Plans are living checklists

`update_plan` accepts:

```ts
{
  steps?: Array<{ id?, title, summary?, acceptance_criterion?, status? }>; // create or revise full list
  add_steps?: Array<{ title, summary?, acceptance_criterion?, after? }>;   // insert/appends
  update_steps?: Array<{ step, title?, summary?, acceptance_criterion?, status? }>;
  remove_steps?: string[];                                                 // id / 1-based index / unique title
  advance_to?: string;
  complete_current?: boolean;
}
```

- A full `steps` revision matches existing rows by `id` (or unique exact title), preserving ids, evidence links, and unspecified statuses while allowing reorder, rename, insert, and removal. Removed rows leave `run_plan_steps`; the append-only `run_steps` ledger stays intact.
- Plans scale to **100** steps (initial guidance remains 3–7 for simple work, larger phases for complex work).
- Statuses support `pending / running / done / failed / blocked / skipped`, with at most one running step: focusing another step automatically closes the previous running step as done. `advance_to` may jump to or reopen any step; `complete_current` closes the active step. Non-mutating callers only observe results through the read-only WATCH projection.
- Acceptance reopen keeps any revised checklist and reopens the last done step. Terminal failure still finalizes running/blocked as `failed` and unstarted pending as `skipped`.
- No SQL migration is needed; `plan_version` increments on each plan revision and is emitted in `run.updated`.

### 3. Universal working charter v2

`AILORA_WORKING_CHARTER` in `@ailora/protocol` is a seven-principle, domain-agnostic charter shared by the Turn contract and Worker prefix:

1. Start from the user's real goal; ask only when a wrong reading would materially change the result, scope, or safety.
2. Deliver the requested artifact or answer, ready to use; final outputs expose only what the recipient needs (no process narration, progress logs, word-count claims, or self-review).
3. Treat the plan as a live aid; revise it when evidence or scope changes and continue.
4. Verify with the right instrument before claiming completion (read the file, run the check, inspect the live page/system, check the source).
5. Make the smallest sufficient change; no unrelated cleanup, speculative features, extra abstractions, or decorative churn.
6. On long, scheduled, or resumed work, keep goal, plan, decisions, evidence, and open questions outside the chat and resume from the last verified point without repeating side effects.
7. Report outcomes faithfully — verified, failed, skipped, uncertain, blocked — with the evidence needed to act.

These principles synthesize official prompt-engineering guidance (concise high-signal instructions, outcome-first framing, context management/compaction, investigate before answering, avoid overengineering) with inspectable open-source agent harnesses and AGENTS.md conventions. They are heuristics, not a controlled cross-domain benchmark; security boundaries and verification remain enforced by code (approval, sandbox, vault, acceptance gate) rather than prompt text alone. The charter intentionally stays seven compact lines so it adds negligible attention burden.

### 4. Quiet desktop hover actions

- The action group is two borderless ghost icons (no pill, background, border, blur, or shadow), still outside the matching bubble side (Ailora right, user left) and vertically centered.
- Reveal is scoped to the bubble itself (`.bubble-wrap:hover` / focus-within), not the full row, after a 180 ms settle delay; leaving hides immediately. Sweeping across the stream no longer flashes buttons.
- Icons use muted ink at reduced opacity and a 26 px visual box with an invisible 44 px hit area via `::after`; right-click, touch/pen long-press, and selection-hide behavior are unchanged.

### 5. Runtime-contract eval baseline v2 (18 gates)

- `evals/run-evals.mjs` runs 18 offline deterministic gates via `evals/local-harness.mjs` (Promptfoo removed by ADR-0054). Each gate imports the real built server/protocol modules from `apps/server/dist` / `packages/protocol/dist` (never fixtures that merely echo expectations) and checks one current invariant from ADR-0021–0028:
  - Agent Core & prompts: explicit Turn controls, unbacked-claim validator, conversation tool boundary, strict delegation schema, charter injection/rules, timestamp hygiene.
  - Plans/worker/acceptance: living plan revision/add/patch/remove/100-step limit, read stats + unavailable shell, acceptance deliverable excerpt/sanitization/recovered-shell handling.
  - Security/attention: high-risk `once` scope, payment pre-approval 15m TTL, connector policy default/deny, untrusted wrapping, SSRF/metadata/DNS rebinding, skill vetting/least privilege, vault redaction/surrogates, out-of-band approval gate, quiet-hours wrap.
- The old Fast Path routing cases, missing prompt file, and placeholder provider are removed. `pnpm eval` builds the workspace first, then expects **18/18** pass with zero errors.

## Consequences

- Writing tasks no longer fail because a model probes shell for character counts; `read.stats` is the deterministic path.
- Long or evolving work can replan freely while preserving step ids, evidence, and user-visible progress; plans remain auditable and bounded.
- The shared charter covers writing, coding, browsing, scheduled jobs, and long-horizon work with a documented evidence boundary.
- Chat stays calmer: bubble controls appear only on intentional bubble hover/focus and stay visually light.
- `pnpm eval` is now a real executable gate aligned to the current architecture; future changes to prompts/routing/models must keep it at 18/18.
- Historical runs keep their stored summaries/plans; new runs use the fixed behavior.
