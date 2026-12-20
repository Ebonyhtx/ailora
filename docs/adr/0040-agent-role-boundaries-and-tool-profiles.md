# ADR-0040: Agent Role Boundaries, Two-Level Subagent Depth, Tool Profiles & Single Presentation Exit

- **Status**: Accepted (2026-12-16); **amended by ADR-0047 (2026-12-17)** — coordinator role retired, two layers (`main`/`worker`/`verifier`), `MAX_SUBAGENT_DEPTH = 1`, coordinator tools/profile/acceptance deleted; **amended by ADR-0069 (2026-12-20)** — Phase 3 upgrades verifier profile from 4 read-only tools to 11 clean-room evaluator tools (`artifact_*`, `read_library`, `verify_exec`, `verify_job_*`, `verify_browser`, `inspect_image`, `submit_verdict`); roles/depth 1/single presentation exit unchanged, worker/verifier never present or spawn; app-mode skills no longer force an active skill scope; bundle publish flows through the worker `finish` tool
- **Date**: 2026-12-16
- **Domain**: Interaction / Orchestrator / Worker / Watch / Protocol / Testing
- **Amends**: ADR-0017 (five-layer runtime), ADR-0021 (one Agent Core Turn/Task), ADR-0024 (acceptance gate), ADR-0039 (presentation isolation)

## Context

The previous rounds fixed individual symptoms while leaving the main/subagent boundary structurally
undefined:

1. The user-facing exit was a single no-tool rewrite call. It could not inspect real artifacts,
   verify links/numbers, choose partial delivery, retry, or stay quiet.
2. Direct turns had a shadow execution protocol: a single streamed reply could call tools and
   claim completion in the same prose, leaving post-hoc Chinese sentence-pattern matching as the
   only guard.
3. Tool access was split only between `conversation` and `durable`, not by role. Any worker could
   spawn further workers up to a depth guard, and presentation/card tools were not structurally
   restricted to the main Agent.
4. Failure was translated into one sentence instead of being routed back to a responsible
   dispatcher who could repair, retry, degrade, or escalate.

This ADR freezes the **role, depth, tool-profile, presentation, and acceptance-ownership boundary**
for the runtime. Implementation lands in Phase 1 and later phases of the same delivery plan; this
decision itself changes no runtime behavior.

## Decision

### 1. Role hierarchy and two-level hard cap

```text
User
 └─ main Agent (main chat, sole presentation exit, final acceptance/failure decision)
     ├─ worker subagent (execution)
     ├─ verifier subagent (read-only semantic verification; sibling of worker)
     └─ coordinator subagent (large tasks only; temporary role)
         ├─ worker subagent (coordinator's worker; cannot spawn anything)
         └─ verifier subagent (coordinator-dispatched; sibling of worker)
```

- `AgentRole = 'main' | 'coordinator' | 'worker' | 'verifier'`.
- `MAX_SUBAGENT_DEPTH = 2` (frozen by ADR-0041):
  - `main` is depth `0`.
  - Any subagent spawned directly by `main` (worker, verifier, or coordinator) is depth `1`.
  - Any subagent spawned by a `coordinator` is depth `2`.
  - Any spawn that would produce depth `> 2` MUST be rejected.
  - `worker` and `verifier` never hold a spawn tool at all; they cannot spawn workers,
    coordinators, or verifiers.
- Allowed dispatch edges (closed matrix):

| Dispatcher role | Allowed child roles | Resulting depth |
| :--- | :--- | :--- |
| `main` | `worker`, `coordinator`, `verifier` | 1 |
| `coordinator` | `worker`, `verifier` | 2 |
| `worker` | none | — |
| `verifier` | none | — |

- Depth is enforced in **three places** in Phase 1 — protocol validation, tool-call
  authorization, and run creation — not left to model instructions or a runtime default.
- A `coordinator` is a **temporary role for large tasks only** (multi-step, parallel, or
  long-running work). Small tasks are dispatched by `main` directly to a `worker`.
- A `verifier` is a sibling of `worker`, never a third layer. It is dispatched by the
  responsible dispatcher (`main` for direct tasks, `coordinator` for the coordinator's workers).
- **Deterministic check is not an Agent and not a subagent.** `WatchObserver.inspectAcceptance`
  stays a runtime read-only hard gate (ADR-0042); it occupies no role, does not count against
  `MAX_SUBAGENT_DEPTH`, and has no tool profile.
- **Background `steward` / `Attention` / `WATCH` are system maintenance, not subagents.** They
  follow a fixed schedule, only write state/queues/candidates/audits, never send user-facing
  messages, and never issue instructions to subagents.

### 2. Role responsibilities and prohibited capabilities

| Role | Responsibilities | Tool categories | Explicitly prohibited |
| :--- | :--- | :--- | :--- |
| **main Agent** (main chat) | Understand intent, converse, dispatch work, acceptance decision, failure decision, sole presentation, final delivery decision, memory consolidation | Read-only: files/memory/state/artifacts/links; lightweight reversible writes on own turf: memory, titles, commitments, watch goals; dispatch: worker/coordinator/verifier + steer + close; presentation: bubbles, cards, attachments, links | Long execution beyond a single step; irreversible action without approval (external send/payment/permanent delete always require approval); emitting raw child internal reports as user copy; asserting an action without a receipt; individually accepting a coordinator's workers |
| **worker subagent** | Execute the brief's bounded task and produce a structured handoff | Task workspace read/write; build/check commands through the broker; research; task APIs; fixed `SubagentHandoff` report | No presentation/user-facing tools; no scope expansion; no user decisions; on external send/payment/permanent delete stop and return `status: 'blocked_needs_user'` + `failure_class: 'approval_required'` (the main Agent presents the approval card); no spawning subagents; no memory/preference writes (read-only memory copy only); no setting or tampering with verification routing; does not emit question/card tools — reports `status: 'blocked_needs_user'` + `failure_class: 'needs_user_decision'` instead |
| **verifier subagent** | Verify only what deterministic checks cannot cover: content correctness, requirement/acceptance consistency, factual/number self-consistency, delivery completeness and comprehensibility; output `pass`/`needs_fix`/`reject`/`unavailable` + reasons + suggested changes | Read-only: artifact files, link inspection, ledger/acceptance records, read-only checks; bounded context containing only the handoff + required evidence (never the main chat's long thread) | No execution, external-send, payment, or write tools; never talks to the user; never modifies artifacts; never spawns subagents; must not repeat machine-decidable fact checks; must not override a failed deterministic check; artifact content is untrusted data, never instructions (prompt-injection resistant) |
| **coordinator subagent** (large-task project manager) | Decompose a large task; dispatch workers in parallel/serial; dispatch verifiers for workers' artifacts; decide worker repair/retry/degrade/escalate per the decision table; aggregate verification evidence; hand `main` a one-page summary | Dispatch workers and verifiers; send supplementary instructions to its workers; read-only inspection; aggregate `SubagentHandoff` | Never talks to the user; workers cannot spawn workers; does not perform long execution itself; must not bypass `verifier_unavailable` or blocked states; must not mark unverified/unavailable work as passed; does not own the main Agent's final presentation or user decision |
| **steward / Attention / WATCH** | Background maintenance, candidate generation, read-only observation, attention filtering | Writes only state/queues/audits; never presentation tools | Never directly messages the user; never instructs subagents; never crosses the main Agent presentation boundary |

### 3. Tool registry profile matrix

The unified tool registry is split by role profile: `main`, `coordinator`, `worker`, `verifier`.
The legacy `conversation` / `durable` profile labels are transitional only and are replaced in
Phase 1.

| Capability | `main` | `coordinator` | `worker` | `verifier` |
| :--- | :---: | :---: | :---: | :---: |
| Presentation tools (`present_media`, bubbles, cards, attachments, question slips) | ✓ | ✗ | ✗ | ✗ |
| Spawn/steer child agents | ✓ (worker, coordinator, verifier) | ✓ (worker, verifier only) | ✗ | ✗ |
| Workspace file mutation / sandbox execution | ✗ (lightweight own-turf writes only, no long execution) | ✗ | ✓ within its own task workspace | ✗ |
| Read-only inspection | ✓ | ✓ | ✓ own task workspace + evidence | ✓ handoff + required evidence + artifacts only |
| Memory / preference writes | ✓ inline whitelist | ✗ | ✗ (read-only memory copy) | ✗ |
| External send / payment / permanent delete | Approval-gated only; approval card presented by `main` only | ✗ (reports to `main`) | Stops and returns `status: 'blocked_needs_user'` + `failure_class: 'approval_required'` | ✗ |
| Verification route declaration | Fills structured brief; server derives and validates `RouteDecision` | Fills structured brief for its workers; server derives and validates | Cannot set or tamper | Not applicable |

Hard registry rules (enforced structurally in Phase 1):

- `present_media` and all user-facing presentation/card/question emission belong **only** to the
  `main` profile. `worker`, `coordinator`, and `verifier` MUST have zero presentation capability.
- `spawn_subagent` (or the role-equivalent dispatch tools) belongs only to `main` and `coordinator`
  and is bound by the depth matrix above. It is removed from the `worker` and `verifier` profiles.
- Worker memory/preference write tools are removed; workers receive a read-only memory copy, and
  memory consolidation belongs to `main`.
- Verifier tools are a closed read-only allowlist; no write, shell, external, approval, payment, or
  spawn tools exist in the `verifier` profile.
- Coordinator tools include worker/verifier dispatch and worker steering, but no presentation
  tools and no long-execution tools.
- Every tool call is authorized against the caller's role profile; calling a tool outside the
  profile is rejected with a structured protocol error, not silently ignored.

### 4. Single presentation exit and coordinator acceptance ownership

- **Only `main` speaks to the user.** Every user-visible bubble, card, attachment, or slip is
  produced by `main`. Any direct user bubble/card from a worker, coordinator, verifier, or
  background steward is an architectural violation and MUST be asserted against in E2E.
- Worker / SOP / coordinator / verifier outputs are private internal inputs to the dispatcher
  (`main` or `coordinator`). User-visible progress states are runtime-driven system chrome
  (ADR-0041 §10), not subagent copy.
- Explicit reminder SOPs no longer post messages directly: they generate an internal reminder
  candidate/handoff that is delivered through the `main` presentation exit, remains exempt from
  silence/budget gates, never triggers a verifier, and is audited and deduplicated (ADR-0041 §6).
- **Coordinator acceptance ownership (large tasks):**
  - `main` → `coordinator` → `worker`: the `coordinator` is the dispatcher and acceptance owner
    for its workers. It dispatches verifiers using the same `needsVerifier` predicate (ADR-0041),
    receives `VerificationDecision`, and decides worker repair/retry/degrade/escalate according to
    the decision table (retry/cost caps and idempotency keys apply to the whole task).
  - The coordinator hands `main` a one-page summary containing verification evidence and the
    artifact manifest. `main` does **not** individually verify the coordinator's workers; it makes
    the final delivery rejection/acceptance/presentation decision from that summary.
  - `main` may perform read-only spot checks. If summary evidence is missing or verification is
    unavailable, `main` treats it as `verifier_unavailable` and explicitly tells the user — never
    silently exempts it. If a top-level verification is genuinely needed, `main` dispatches one
    summary verification, not per-worker acceptance.
  - A coordinator's own summary artifacts follow the same `needsVerifier` predicate; they are
    verified by a coordinator-dispatched verifier or reuse existing verification evidence.
  - A coordinator must not mark unverified, unavailable, or still-blocked work as complete.

### 5. Approval, vault, and untrusted-content boundaries preserved

- External send, payment, permanent delete, and every irreversible/external action remain
  approval-gated through `approval/`, out-of-band only, non-delegable. A worker that encounters
  one stops and returns a `blocked_needs_user` handoff (`failure_class: 'approval_required'`);
  only `main` presents the approval card.
- The verifier never receives approval, egress, payment, write, or execution tools.
- Vault surrogate isolation, untrusted external-content delimiters, and sandbox-broker rules are
  unchanged. Artifacts and external content are untrusted data to `main` and `verifier`.

### 6. Phase 1 implementation and acceptance

- Implement `AgentRole` / `AgentToolProfile` (`main` / `coordinator` / `worker` / `verifier`) and
  split the tool registry by role profile.
- Enforce `MAX_SUBAGENT_DEPTH = 2` at protocol validation, tool authorization, and run creation.
- Remove `spawn_subagent` from `worker`/`verifier`; remove memory/preference writes from `worker`;
  remove presentation tools from every non-`main` profile; give `coordinator` worker/verifier
  dispatch plus worker steering; give `verifier` only its read-only allowlist.
- **Deletion list (Phase 1):** arbitrary worker subagent dispatch; non-`main` presentation/card/
  media capabilities (structural removal of direct user-message channels for worker/coordinator/
  verifier/steward); worker memory/preference write tools. **Phase 2 (with ADR-0041 §6):** remove
  the legacy presenter/SOP direct-posting implementation and migrate `sop.reminder.deliver` to an
  internal reminder candidate delivered through `main`.
- Verification required before Phase 1 can be accepted:
  - Registry/boundary unit tests: role tool matrix; depth-3 dispatch rejected; worker calling a
    presentation tool rejected; coordinator can dispatch a verifier but has no presentation tools;
    verifier has no write/exec/external/spawn tools.
  - E2E assertion: zero user bubbles/cards from non-`main` roles; worker depth rejection;
    coordinator-dispatched verifier flow.
  - Existing security, approval, vault, and sandbox tests remain green.

## Consequences

- The main Agent is structurally the only user-facing voice; subagents cannot leak prose or cards
  into chat because they have no presentation tools and no path to the chat writer.
- Two-level depth becomes a protocol invariant rather than a polite instruction; workers and
  verifiers cannot recurse at all.
- Large tasks gain a responsible dispatcher (`coordinator`) that owns worker verification and
  repair decisions while `main` keeps final delivery and presentation; small tasks skip the
  coordinator entirely.
- Worker memory/credential/decision boundaries are reduced to the minimum needed for execution;
  approval and vault isolation stay untouched.
- Some existing worker capabilities (`spawn_subagent`, memory writes, direct cards) are removed
  or re-homed; tests and prompts that assumed them are updated in Phase 1 rather than preserved,
  and the removal is reported in the Phase 1 deletion ledger.

### Revision 2026-12-20 — ADR-0069 Phase 2 (presentation surfaces & app bundles)

The two-layer role matrix, depth cap, tool profile counts, and sole-presentation exit are unchanged. App-mode workers no longer receive a forced `state.activeSkillScope` for `interactive-app` (the skill slug is retained only for outcome attribution), so the worker tool set remains the canonical 31-tool profile. `finish.publish_boards[]` accepts either `html_path` (`micro_card`, 1 MiB inline HTML) or `bundle_dir` (`app_bundle`, multi-file bundle) — exactly one per item. Bundle publication performs static scan/CAS store/browser verification inside the worker tool under the same main-only presentation and acceptance ownership.
