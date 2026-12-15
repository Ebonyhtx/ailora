# ADR-0036: Token-Cache Root-Cause Optimization & Continuous Real-Model Acceptance

- **Status**: Accepted (2026-12-15)
- **Date**: 2026-12-15
- **Domain**: LLM Gateway / Worker / Interaction / Watch / Orchestrator / Web UI / Testing
- **Amends**: ADR-0008 (prompt-prefix caching), ADR-0024 (worker transcript/acceptance), ADR-0027/0033 (acceptance evidence and delivery UI), ADR-0034 (long-horizon runtime)

## Context

Real-user sessions with simple requests (a greeting, three short articles, one HTML app) were
consuming 1.2–6.2M provider tokens with only ~68–90% prompt-cache hit rate. Root-cause analysis
of the real model flow, logs, and `model_usage` ledger found architectural causes rather than
isolated prompt tweaks:

1. **Worker rounds dropped tool results.** Each ReAct round called `generateText` with
   `maxSteps: 6`; only the final assistant text was added back to the next round's messages.
   Tool calls and results were replaced by a compact transcript, so the model re-read the same
   library articles and workspace files across rounds and burned tokens on verification loops.
2. **`read_skill` omitted `read_library`.** Activating the interactive-app skill locked out
   Collection reads, so app generation looped over `glob`/`grep` instead of reading sources.
3. **Provider output budget was not passed.** The gateway did not forward the route's
   `maxOutputTokens`, leaving providers at a small default, truncating large app HTML/tool calls
   and triggering retries.
4. **Progress detection counted browser smoke tests as new progress.** Repeated passing smoke
   checks reset the stagnant-round counter, permitting over-verification loops.
5. **Acceptance judged truncated raw HTML.** The acceptance excerpt collector sliced large HTML
   from the head (head CSS), so a valid JS-rendered app looked like truncated code and caused a
   false reopen that doubled the run's tokens.
6. **Steward memory updates invalidated the interaction prompt prefix.** `USER.md`, `MEMORY.md`,
   preferences, and alignment notes were embedded in the supposedly immutable system prefix;
   post-turn memory reconciliation changed that prefix on almost every turn and dropped cache
   reuse to ~68%.
7. **`model_usage` aggregated multi-step tool loops into one row.** Cache/token audits could not
   observe each provider call, and a single cold orchestration call polluted per-run warm-cache
   percentages.
8. **No fixed continuous real-model acceptance flow** enforced budget caps, backend data-flow
   review, full UI click-through, screenshot inspection, and long-run cache hit floors together.

## Decision

### 1. Carry the provider tool conversation across worker rounds

- `ModelGateway.generateText` returns the SDK's `responseMessages` (assistant/tool trail for all
  steps in the call). The built-in worker appends these messages across rounds instead of
  projecting a separate transcript; tool schemas and the system prompt stay byte-identical for
  the run so the provider cache prefix remains stable.
- While carried messages exist, per-round dynamic repo-map/retrieval/resume/library-cache
  prefaces are skipped (the model already has the exact tool results). Mid-flight steers, empty
  rounds, and loop-guard notes remain append-only user messages.
- Long-horizon context stays bounded: when carried messages exceed 420k serialized characters,
  complete early assistant/tool groups are folded into a single compaction note (target ~280k
  chars) backed by the durable rolling summary/plan.
- `read_skill` is treated as a pure-read capability; `read_library` is allowed by both system
  skill scopes; successful app-mode `worker.browser` checks alone never count as progress.
- `write` returns deterministic `content_stats`; `smoke_test_html` success returns an explicit
  `next_action` telling the worker to call `finish` instead of re-reading/re-testing; system and
  interactive-app playbook text prohibit redundant post-write re-reads and `data:` URLs.
- `write` and `finish.deliverable_paths` resolve a Markdown deliverable's Collection title from
  `artifact_title` (stripping a copied `.md` extension), otherwise from the first H1 heading,
  before falling back to the filename.
- Common source-code extensions (`.mjs`, `.cjs`, `.js`, `.ts`, `.py`, `.sh`, etc.) are classified
  as text MIME types, and acceptance excerpt collection also recognizes source extensions. This
  prevents a delivered script from being treated as `application/octet-stream` and hidden from the
  acceptance judge (which previously caused a false reopen and doubled the run's tokens).
- Referenced Collection items (`input_refs` library ids) are hydrated once into the initial frozen
  prompt instead of spending extra `read_library` rounds; app-mode runs preload the
  `interactive-app` playbook and in-place-update runs preload the current app HTML. The playbook
  scope is active from the first tool call. This removes avoidable tool rounds and early
  uncached-tool-result misses without weakening read-before-modify or skill scope enforcement.
- OpenAI-compatible provider routes preserve the exact raw `function.arguments` JSON string the
  model emitted across steps/rounds: the gateway wraps the model with
  `wrapOpenAICompatibleRawToolInput` (`llm/catalog.ts`), stashes the raw string in provider
  metadata, and restores it on the next request. The AI SDK otherwise parses tool arguments into
  an object and reserializes them, which changes whitespace/escapes and breaks the provider
  KV-cache prefix right after the reasoning block on large tool calls (e.g. 20 KB HTML writes).
- Worker planning guidance asks the model to create `update_plan` as part of its first
  substantive work step (combined with the first write/action) rather than burning a separate
  planning-only model round, cutting latency/tokens and avoiding a cold-suffix replay while the
  provider cache is still materializing.

### 2. Bound provider output budgets

- The gateway passes `maxOutputTokens` to every model call from the route profile, capped at
  65,536 (minimum 1,024), with an explicit request override. This prevents small provider defaults
  from truncating tool calls or HTML outputs while still capping runaway reasoning profiles.

### 3. Keep the interaction prefix stable while memory evolves

- `loadTurnAgentContext` stores a per-thread frozen baseline snapshot in
  `system_meta` (`turn_prompt_snapshot_v3:<threadId>`, baseline-only). The cached system prefix
  contains the baseline contract, identity/soul, tool schemas, user portrait, preferences,
  alignment notes, and pinned core memory from that baseline.
- Steward memory updates (USER.md/MEMORY.md/preferences/alignment changes) are delivered as a
  complete line-level `<memory_update>` diff against the frozen baseline in the current turn's
  dynamic suffix. The diff is re-emitted in full every turn until the baseline is refreshed, so
  it can never be silently lost or go stale when earlier history is compacted; there is no
  clipping of added/removed lines and no one-shot commit marker. Small diffs keep the immutable
  prefix hash identical across normal memory updates. If the diff exceeds a bounded budget (24
  changed lines or 1,800 characters), the baseline is refreshed atomically once instead of
  truncating any line.
- Explicit IDENTITY/SOUL changes (renaming, personality proposals) intentionally refresh the
  baseline once. Day-0 reset clears stored snapshots (`turn_prompt_snapshot_v%`).

### 4. Judge HTML deliverables from complete evidence

- `summarizeHtmlForAcceptance` produces a bounded digest containing title, headings, control and
  inline-script statistics, visible text, and script-embedded text/content strings extracted from
  JS data/rendering literals. Raw HTML is never sliced from the top.
- Acceptance excerpts for HTML artifacts use this digest plus managed-browser smoke-test evidence,
  so JS-rendered apps are judged on their actual content instead of head CSS.
- Acceptance prompts include a separate host-verified metadata ledger derived from deterministic
  host checks and the same delivery ledger used for the chat reply: it states whether a Collection
  item is stored and visible, whether it is shown as an app preview, whether it is part of the
  root run's delivery group (board preview entries and child runs are never falsely grouped), or
  whether a file exists only in the run workspace. Deliverable titles/text/closing notes are
  treated as untrusted content and any metadata-like marker they contain is neutralized, so the
  judge cannot be tricked by forged metadata and does not reopen correctly delivered runs.

### 5. Record per-provider-step usage

- For multi-step tool loops, `generateText` and `streamText` write one `model_usage` row per
  provider step with that step's input/output/cache-read/cache-write/reasoning tokens and cost;
  single-step calls record one row as before. The response still reports aggregate totals.
- This makes the call count, token totals, and cache hit rate in the Usage UI and audits match
  actual provider calls, enabling a real warm-cache metric.

### 6. Fixed continuous real-model acceptance flow

- `pnpm e2e:agent` (`scripts/e2e-agent.mjs`) boots an isolated server with a real provider and
  managed browser sidecar and runs A01–A16 continuously in one session/day: onboarding/model
  readiness; memory/name preference; three-article delivery group + adaptive ZIP downloads;
  app-from-articles generation; app iteration; coding deliverable; one-shot + recurring reminders;
  unattended routine setup slip; approval-gate deny/stop; long-term continuity; Collection
  workbench (upload/filter/reader/split editor/unified search/trash restore/device files);
  Watch×routine linkage for a daily AI headline briefing (pending slip creates nothing, approval
  creates one linked goal + agent routine, detail shows derived status/next run/linked routine/
  activity); Watch deep usage (sub-goals, linked routine permission/enable controls, manual run
  history and activity, completion/restore); branch lifecycle + six Settings tabs including
  smart-matched official model pricing; mobile touch long-press menus and responsive checks; and
  the full backend + UI audit (every footprint plan step/evidence row, request ledger entry, and
  personality card).
- The flow enforces hard USD and total/per-scenario token caps, scenario timeouts, and records
  token/cache metrics for every surface from per-provider-step usage rows. Substantial long task
  runs (>=80k aggregate provider input across all planes of the run and multiple calls, with each
  plane's cold first call excluded) must keep their warm prompt-cache hit rate at or above 97% by
  default; aggregating the run across planes prevents plane splitting (or a small auxiliary
  orchestrator/scheduler row) from masking worker misses. Cache/token regressions fail the flow.
  Small/quick tasks and short turn-by-turn chat have an unavoidable uncached tail (new
  user/assistant/tool messages) relative to their small 12-40k prompt, so they are still reported
  and chat groups are held to a 90% prefix-reuse floor that catches prefix-invalidating
  regressions (steward memory updates previously dropped reuse to ~68%) without penalizing
  mathematically unavoidable new-turn tokens.
- Every task scenario asserts the worker run completed and passed acceptance (failed/closed runs
  cannot pass the flow just because deliverable cards appeared).
- The flow audits redacted server logs/secrets, DB data-flow invariants, clicks every footprint
  plan step/evidence row, request ledger record, and personality card, captures desktop/mobile
  screenshots for visual inspection, and writes `report.json`, `REPORT.md`, `backend-audit.json`,
  `ui-audit.json`, and `efficiency.md`.
- Real-model credentials are supplied only via gitignored `.env.e2e-agent`, process
  env vars, or a gitignored local seed vault. An explicit `AILORA_AGENT_E2E_API_KEY` takes
  precedence over seeded credentials and configures the model through `/api/models/quick-setup`
  with optional provider/base URL/protocol/reasoning/model fields. Secrets are never printed or
  committed.

### 7. Root-cause-only optimization rule

Token/cache issues must be fixed in the behavior contract, tool loop, prompt architecture, or
full-cycle data flow with regression tests. Patch-style, one-off, or hidden-regression workarounds
are rejected: every optimization must preserve quality, approval/security invariants, and
observable behavior while reducing redundant context, tool calls, or cache invalidation.

## Consequences

- Worker runs with tool loops no longer re-read files across rounds. Pre-review real-model runs
  (before the seeded key was exhausted) reduced app/article generation to short multi-step runs:
  full1 passed 10/11 with 1,714,742 input / 148,928 output tokens and 95.8% overall cache hit;
  full3 passed 9/11 with 1,059,172 input / 85,525 output tokens and 95.7% overall cache hit, and
  exposed A04/A05 warm-hit at 96.3% plus the A08 routine-slip issue.
- The context-preloading change (library refs, app playbook, existing app HTML), raw tool-call
  cache-prefix preservation, the pricing smart-match fallback, and the Watch↔routine linkage are
  covered by unit/integration tests and the expanded fixed flow. With the user's dedicated
  `deepseek-v4.1-flash-1214` credentials in a gitignored local seed vault, the final
  `agent-jy-final7` run passed A01–A16 16/16 with zero console/page errors and zero cache-gate
  violations: 820,155 input / 77,245 output / 763,648 cache-read tokens (93.1% overall; long-run
  warm hit A04 99.1%, A05 99.1%, A06 98.7%; chat prefix reuse 91.9%; every run with >=80k input
  above the 97% floor), estimated catalog cost $0.0571. Earlier intermediate runs exposed the A04
  raw tool-argument cache break (warm hit 94.1%), an A06 harness selector bug, an A03 false
  acceptance reopen caused by missing deterministic Collection/delivery-group metadata, and
  branch deletion leaving branch-owned goals/routines with dangling thread references; each was
  fixed at the root with regression tests. A follow-up independent review hardened the acceptance
  evidence into a separate untrusted-content-safe host ledger derived from the real delivery
  ledger (excluding board previews and child runs from false delivery-group claims), cascaded
  goal deletion detachment, same-thread backup link validation and strict restored-config
  normalization, per-row scheduler quarantine for malformed routines, migration JSON guards, and
  generic model-price assertions in A14; A12 now validates the bare daily-briefing sentence
  creates a Watch goal by default. These are covered by server tests (202 total) and the final
  `agent-jy-final7` run.
- Acceptance excerpts no longer truncate deliverables silently: the collector budgets 24k chars
  total / 12k per file with head+tail and an explicit `摘录裁剪` marker, and the Watch acceptance
  judge is instructed not to mistake an excerpt boundary for a truncated file. This fixed a
  false-reject/reopen loop on legitimate ~10 KB script deliverables (A06 previously exhausted its
  token cap after an unwarranted reopen).
- Interaction cache reuse stays stable across steward memory reconciliation; long-run cache
  floors are measurable per provider call instead of per generateText aggregate and are evaluated
  on the task run's provider-call aggregate.
- `model_usage` row counts increase for multi-step tool loops (expected; totals and cost remain
  additive). Audit scripts and UI usage counts should treat rows as provider calls.
- The frozen prompt baseline is per-thread; an explicit identity/soul edit or Day-0 reset causes
  one intentional cold-cache turn. Small early-turn conversations can still be below 97% total
  hit rate because the cold first call is larger relative to context; the enforced 97% floor
  applies to long/multi-call runs with the cold call excluded.
