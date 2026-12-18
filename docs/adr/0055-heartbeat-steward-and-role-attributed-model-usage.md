# ADR-0055 · Low-Frequency Heartbeat Steward & Role-Attributed Model Usage

- **Status**: Accepted and implemented (2026-12-17); **amended by ADR-0060 (2026-12-18)** — delivery policy simplified to fixed windows + 15-minute quiet reflection + model `notify/digest/silent`; budget/quiet hours/focus/feedback debt/attention score removed
- **Scope**: Steward / Orchestrator / LLM / DB / Interaction / Web UI / Testing
- **Related**: ADR-0038 (attention gate), ADR-0040/0041/0047 (roles and sole presentation exit), ADR-0050 (human checkpoints), ADR-0054 (system-meta registry and timer model)

## 1. Low-frequency heartbeat steward (5.4-H)

### 1.1 Boundary

The heartbeat is **background maintenance, not a subagent or second persona** (ADR-0040/0041).
It holds no presentation tools, never sends user bubbles/cards, and never instructs subagents.
When a wake judges that something is worth surfacing, it enters the existing **Attention Gate**
(`AttentionGate.evaluateAndEnqueue`) as a normal `digest` / `run_alert` / `approval` item; the
Gate's focus mode, quiet hours, daily interruption budget (`ui_prefs_v1.max_proactive_per_day`),
dedupe, cooldown, expiry and feedback debt rules remain authoritative. No parallel message table,
notification channel or delivery state machine is added.

### 1.2 Windows, misfire and scheduling

- Default local-time windows (user timezone): 3/day = `09:00 / 13:00 / 20:00`; selectable 1–4/day
  (`1` = `09:00`; `2` = `09:00 / 20:00`; `4` = `08:00 / 12:00 / 16:00 / 20:00`).
- `steward/heartbeat.ts` computes timezone/DST-aware window timestamps. A missed window is caught
  up **once** (latest due window only, never a backlog); it does not replay earlier windows.
- Scheduling reuses the single `SystemTimerScheduler` chain from ADR-0054 §1.8: the heartbeat job
  supplies a dynamic `schedule(nowMs)` returning the next local window or a pending event's
  short-wake time. No extra timer or 10-second scan is added.
- Event triggers queue an `available_at` short wake (default 15s delay, 30-minute per-trigger
  cooldown, max 3 notified events/day, plus the shared Attention Gate daily budget). `main.ts`
  queues `progress_needs_attention` when the root progress state settles on `needs_attention`.
- Settings (`分寸` → `静谧时段与主动提醒`) expose `heartbeat_enabled` and
  `heartbeat_checks_per_day` (1–4) via `ui_prefs_v1`; PATCH settings calls the timer wake hook so
  changes take effect immediately.

### 1.3 Read-only candidate snapshot and silent judgment

Each wake reads a bounded, read-only snapshot (no state mutation):
pending approvals/checkpoints, failed/awaiting-user runs, pending root handoffs, failed routines,
and the latest read-only look-candidates snapshot (`steward/look-candidates.ts`; A13 consumer).
The candidate title/detail are treated as untrusted data (`wrapUntrustedToolResult`).

Policy gates run before spending model tokens: disabled prefs, `deep_focus`/`quiet` focus,
recent user interaction (<5 min), proactive preferences disabled, quiet hours, exhausted daily
budget, event cooldown/daily cap and already-handled candidate cooldowns (6h + unresolved
attention dedupe). The remaining candidate is judged by a cheap `fast_cheap` model call
(`plane: steward`, `layer: steward`, 4s timeout, 96 output tokens) that must return strict JSON
`{"decision":"notify"|"silent","reason":"..."}`. Missing model, timeout, error, prose/fence or
malformed output **fail closed to silence**. The model only chooses notify/silent; the surfaced
title and copy are deterministic runtime strings from the candidate.

Every wake — notify or silent — writes a `steward.heartbeat.wake` audit row with trigger/key,
candidate summary, decision/reason, gate `surface_target`/`attention_id`, model trace and cost.
Model calls go through `ModelGateway`, so usage/cost is recorded in `model_usage` under
`plane='steward', layer='steward'`. When the Gate queues a capsule/digest item, the existing WS
event flush updates the current chrome; no direct user message is sent.

## 2. Role-attributed model usage (A18)

- `ModelLayer` and `model_usage.layer` converge from the old five-layer labels
  (`chat/router/worker/watch/attention`) to role attribution: `main | worker | verifier | steward`.
  Default mapping: interaction/orchestrator → `main`, capabilities → `worker` (explicit
  `verifier` for verifier runs), steward → `steward`.
- Migration `0030_role_layers.sql` rebuilds `model_usage` with the new CHECK and maps legacy
  rows (`chat/router→main`, `watch/attention→steward`, `worker→worker`), recreating the
  `v_run_cost` view and indexes; `PRAGMA foreign_key_check` guards the rebuild.
- `ModelGateway.getUsageBreakdown` normalizes legacy labels for restored legacy snapshots before
  grouping `by_layer`, and the Usage settings labels render `main/worker/verifier/steward`
  (`主对话 / 执行代理 / 核验代理 / 后台管家`).

## 3. Red lines preserved

Heartbeat never writes messages/handoffs/approval decisions and never bypasses Attention Gate
quiet hours, focus, budget, dedupe, expiry or feedback debt. Approval/payment/delete/external-send
red lines, tool profiles and sole-main presentation exit are unchanged.

## 4. Tests

- `apps/server/src/__tests__/heartbeat.test.ts`: timezone/DST windows, misfire catch-up once,
  event scheduling/cooldown/daily cap/shared budget, fail-closed no-model/timeout/invalid
  output/silent/quiet/recent-interaction/disabled/focus outcomes, deterministic look-candidate
  notification through AttentionGate, audit rows, and `model_usage` steward-role attribution.
- `apps/server/src/__tests__/db.test.ts`: migration `0030` maps legacy layer rows and rejects
  old labels while accepting `verifier`.
- `apps/server/src/__tests__/llm.test.ts`, `phase2-acceptance.test.ts`: role-layer usage
  breakdown and acceptance main-layer metric compatibility (`main` + legacy `chat` read path).
- `apps/web/src/__tests__/web.test.tsx`: Settings heartbeat toggle/frequency labels and Usage
  role labels; existing settings regression suite updated for unique number-step aria labels.
