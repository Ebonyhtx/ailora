# ADR-0021: One Agent Core with Turn/Task Execution Contracts

- **Status**: Accepted (Waves 1–5 shipped 2026-12-14)
- **Date**: 2026-12-14
- **Domain**: Interaction / Orchestrator / Worker / Protocol
- **Amends**: ADR-0017 (interaction/router/worker relationship). Shipped behavior remains authoritative; Waves 1–4 landed 2026-12-14: Wave 1 (One Agent Core, `delegate_worker`, validator, inline memory), Wave 2 (`run_plan_steps`/worker identity, WATCH projection, `delivery_group`, plan Footprint, `请示` detail, desktop hover actions), Wave 3 (unified sandbox image, tool transcript, acceptance gate, structured code ops) and Wave 4 (Attention Gate, `run_handoffs`, memory v2 four-file identity, steward lifecycles, Day-0 reset). Steering inbox `run_steers` remains scaffolded while `router_signals` carries active steering; **amended 2026-12-18 (ADR-0059)**: `run_steers` was dropped by migration 0032 and `router_signals(worker.steer)` via `enqueueSteer` is the sole durable steering transport.

## Context

The current runtime has three decision points:

1. `interaction` (CHAT) is deliberately not allowed to execute tools; it answers or dispatches.
2. `HybridRouter` uses deterministic regexes (`isDocumentIntent`, SOP phrase matching) and an optional L2 planner to decide whether a turn is chat or a durable run.
3. `worker` runs a separate agent loop with its own context.

This split was intended to protect durability and security, but it made CHAT an incomplete agent and the router a second brain. A request such as “write three Markdown files” could be classified as ordinary chat, after which the model claimed it had dispatched work without any run or artifact. The same class of failure can recur with any phrasing the regex does not cover, because the rewrite only widened one pattern.

The product needs one coherent conversational agent that can answer, read, recall, delegate, and stay available while durable work runs. Durability and approval still require a separate execution contract, not a separate personality.

## Decision

### 1. One Agent Core

Extract a shared Agent Core used by both execution modes:

- context assembly (persona, standing memory, thread summary, dynamic turn context);
- tool registry and tool metadata;
- agent loop and step recording;
- plan manager;
- delegation and steering;
- the same `ModelGateway` and usage accounting.

The Core must not import sandbox drivers, MCP subprocess managers, or raw vault decryption. It receives tools through ports so the five-layer boundary rules still hold.

### 2. Two execution contracts

| | **Turn** | **Task** |
| :--- | :--- | :--- |
| Lifetime | one request | durable, across disconnect/restart |
| Side effects | read-only/presentation; bounded local memory edit only | workspace writes, commands, external calls |
| Tools | read-only + `present_*` + `delegate_worker` / `steer_worker` / `inspect_worker` + whitelisted `inline_memory` tools | full worker tool set + plan + acceptance |
| Budget | per-turn token/latency | `max_rounds` / `max_cost` / `timeout_ms` / disk quota |
| Failure | retry the turn | checkpoint / one reopen / fail-closed |
| Output | reply/cards | progress, plan, deliverables, final reply |

A Turn may edit only whitelisted standing-memory files (`USER.md`, `PROACTIVE_PREFERENCES.md`, and a confirmed `SOUL.md` proposal path) through `inline_memory` tools. It may not write arbitrary workspace paths. A Task is not a second persona: it receives a self-contained task packet and reports to its parent/main agent.

### 3. Thin TurnCoordinator, not a semantic router

- Remove semantic `L0` intent classification (`isDocumentIntent`, SOP phrase matching) as the primary dispatcher.
- Keep a deterministic **Control Fast Path** only for explicit commands and safety: `/spark`, `/stop`, `/cancel`, explicit `/run`, active-run stop, input validation, approval/budget preflight.
- The main agent chooses `delegate_worker` when work needs durable execution. Tool metadata (`execution`, `side_effect_scope`, `requires_approval`) determines whether the coordinator creates a Task, denies the call, or requires approval.
- A **post-turn validator** rejects replies that claim execution (“已写好/已交办/已完成”) without a corresponding tool call, run, or deliverable.
- Built-in SOPs become tools (`run_sop`) or scheduler/UI triggers, not natural-language regex routes.

### 4. Conversation continuity and task control

- Every message is persisted before a model call; the thread owns the conversation, not the Task.
- Per-thread **Turn Lane** serializes/coalesces turns; a new message can interrupt a streaming reply, while task steering does not block the current reply.
- **Task Registry** exposes compact active-task state to the main agent.
- **Steering Inbox** is a durable per-task queue (originally scaffolded as `run_steers`; superseded by `router_signals(worker.steer)` through `enqueueSteer` per ADR-0059, consumed at safe checkpoints; restart-safe and idempotent).
- Task control tools: `steer_worker`, `inspect_worker`, `pause_worker`, `resume_worker`, `cancel_worker`.
- Ambiguous task references are clarified in natural language; no task-selection mode or persistent task chip is introduced.
- Browser sessions are live cards that can be dismissed without stopping; only the explicit stop action ends the session. (Browser-specific decisions are in ADR-0023.)

### 5. User decision ledger

`请示` becomes the durable ledger for **all** items requiring user decision, including question/single-select/multi-select/theme/form cards and approvals. Message-stream cards remain ephemeral: they disappear on decision/expiry, and only the ledger record (with a clickable detail view) persists. Approval decisions still travel only through the authenticated out-of-band approval endpoint; question answers use the card-response endpoint.

### 6. Data contract targets

Implementation waves will introduce, behind feature flags:

- `run_plan_steps` (plan title/summary/status/acceptance/evidence/worker/order);
- `run_steps` extensions (`plan_step_id`, `worker_id`, `tool_name`, `approval_state`, `output_ref`);
- `runs.worker_id`, `worker_label`, `worker_role`, `plan_version`, `acceptance_status`;
- `run_steers` (durable steering queue; scaffolded in migration 0005 and dropped by migration 0032 per ADR-0059, with `router_signals(worker.steer)` as the canonical transport);
- `interaction_cards` (durable card definition/response/expiry/detail);
- `handoff` envelope persistence;
- `prompt_cache_events` (prefix/profile/cache metrics);
- `delivery_group` content block.

No migration is applied in Wave 0; the schema shapes are recorded here for the implementation waves.

## Consequences

- CHAT becomes a complete cognitive agent for understanding and delegation, while side effects still require a Task and approval.
- The failure class “claimed work without action” is caught by a fact validator rather than a wider regex.
- The five-layer safety substrate remains: durable runs, approval, vault, sandbox, watch, steward.
- More responsibility moves into the Agent Core and TurnCoordinator; extraction must preserve ESLint boundaries and prompt-cache stability.
- `AGENTS.md` shipped invariants are not rewritten until the corresponding implementation wave lands; this ADR is the target, not a claim that the target is live.
