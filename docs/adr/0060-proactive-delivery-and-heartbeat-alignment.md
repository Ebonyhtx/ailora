# ADR-0060 · Proactive Delivery and Heartbeat Alignment

- **Status**: Accepted (2026-12-18); Phase 1 behavior implemented 2026-12-18; Phase 2 legacy cleanup implemented 2026-12-19 (migration `0036`, user-approved recommended deletions)
- **Scope**: Steward / Orchestrator / Interaction / Protocol / DB / Web UI / Docs / Testing
- **Related**: ADR-0022 (attention concepts), ADR-0038 (attention & WATCH), ADR-0040/0041/0047 (main presentation exit), ADR-0054/0055 (attention data convergence & heartbeat), ADR-0067 (legacy cleanup)

## 1. Context

Proactive delivery accumulated deterministic policy gates that users could neither see nor control: a daily interruption budget, quiet hours, a `focus_mode` threshold, a deterministic urgency × actionability score with feedback-debt penalty, and a separate fast-model preference gate. These gates duplicate what the main model can judge from a state snapshot plus the user's explicit preference list, and can suppress urgent work (including approval/checkpoint candidates).

At the same time the heartbeat scheduler still limits windows and event wakes with numeric daily caps (1–4 checks/day, 3 event wakes/day), and the approval-bypass flag is written as `false` for every candidate, including `waiting_approval` and `waiting_checkpoint`.

## 2. Decision

### 2.1 User switches and coarse safety gates only

- Keep exactly two user-facing proactive switches: `proactive_reminders_enabled` and `heartbeat_enabled`. Remove the quiet-hours, daily-budget and heartbeat-count controls from Settings; the retired fields remain readable/writable as compatibility inputs but no longer drive behavior. The `PROACTIVE_PREFERENCES.md` file stays as the user's preference list for the model (read-only prompt context), not as regex-parsed delivery gates.
- Retain data-validity and safety gates: expiry/TTL checks, dedupe, cooldown, untrusted-content wrapping, handoff freshness/non-empty checks, `requiresExplicitApproval` handling, and the main-model-only presentation exit.
- Remove from delivery policy: `max_proactive_per_day` / `interrupts_today` budget, quiet-hours checks, `focus_mode` thresholds, deterministic urgency/actionability/attention-score penalty, feedback-debt penalty, and the standalone `steward/preference-gate.ts` fast-model gate. `focus_mode`, feedback-debt API/columns and attention-score fields remain readable for compatibility until their Phase 2 per-concept removal is approved.
- Audit labels and telemetry keep recording the final model decision and gate outcomes; no user-visible setting is added for technical gate internals.

### 2.2 Heartbeat schedule and model-led judgment

- Fixed local-time windows: **09:00 / 13:00 / 20:00**, independent of the retired `heartbeat_checks_per_day`. Remove the event-wake daily cap of 3 while keeping the 30-minute event cooldown, pending-event dedupe and 6-hour candidate cooldown.
- Add a **quiet-reflection wake**: after the user's last message or active run settles and stays quiet for **15 minutes** (`HEARTBEAT_QUIET_REFLECTION_MS = 15 * 60_000`), wake the judge once for a bounded reflection input built from a recent-conversation summary. At most once per quiet period, sharing switches/cooldowns/dedupe with fixed windows; missed windows are not backfilled; no new persistent scheduler process or table is added.
- The snapshot keeps the seven internal candidate classes: `waiting_approval`, `waiting_checkpoint`, `failed_run`, `awaiting_run`, `pending_handoff`, `routine_failure`, `look_needs_action`/`look_new_information`. External freshness is limited to **goal-linked routine results**; no new URL/RSS fetching or mail/calendar connectors. `look_candidates` remains audited.
- The judge prompt includes the state snapshot, the bounded user preference list, and (only for reflection wakes) the bounded recent-conversation summary wrapped as untrusted external content. Output is structured `{ decision: 'notify' | 'digest' | 'silent', reason }`, with **digest retained** and routed to the existing Digest/Capsule surface. `fast_cheap` remains the model tier; missing model/timeout/invalid JSON fails closed to `silent`; every decision writes audit + `model_usage` with `layer=steward`.
- Main acceptance presentation remains the sole user-visible sender: the preference list is included as read-only model context; routine completion with no deliverable may be suppressed by the model with an audited `suppressByPreference`-equivalent outcome (legacy field may be kept for compatibility). Failure, user-required action, reminders, approvals and checkpoints are never silently suppressed.

### 2.3 Approval/checkpoint candidates are never suppressed

- Set `requiresExplicitApproval = candidate.kind === 'waiting_approval' || candidate.kind === 'waiting_checkpoint'`; heartbeat pre-gates must not silence these classes because of quiet/by-proxy policy, budget, focus or proactive preference switches (the approval card itself remains produced by the run/checkpoint path and must remain actionable).
- Approval-related handoffs continue to bypass preference suppression through `requiresExplicitApproval`/`userRequested` semantics. Regression tests cover approval/checkpoint candidates under quiet/budget/focus/proactive-off settings, audit the explicit-approval flag, and verify card creation/resume still works.

### 2.4 Settings and compatibility

- Remove quiet-hours controls, the daily-limit numeric field and heartbeat-count field from the Settings rhythm section; keep the two switches. Remove the frontend's own quiet-hours presence override. Update copy, search index, i18n keys, docs/06 and screenshots.
- Compatibility: `ui_prefs_v1` keeps parsing old fields (no behavior), and `interaction/backup.ts` `RestoredUiPrefsSchema` accepts `heartbeat_enabled` / `heartbeat_checks_per_day` (plus other known fields) so restoring an exported backup no longer silently skips `ui_prefs`.
- Public docs avoid internal provenance terms and describe only the resulting behavior.
- **Phase 2 cleanup note (2026-12-19)**: Migration `0036_phase2_concept_cleanup.sql` removed the retired `focus_mode`/budget columns from `user_state`, the `min_focus_mode`/`feedback`/`feedback_at`/`score` columns and dead `spark_review` kind from `attention_queue`, the legacy `attention_feedback_v1` key, and the retired focus/feedback APIs and protocol fields. The two proactive switches and coarse safety gates remain unchanged.

## 3. Consequences

- Proactive behavior is model-led from a truthful snapshot and the user's own preference list; users control only the two real switches.
- Removing budget/quiet/focus can change interruption frequency; prompt guidance ("assistant duty first"), preference list injection, full audit and regression E2E control the risk. Fail-closed behavior on model errors prevents accidental pushes.
- Approval and checkpoint candidates remain reachable and are no longer swallowed.

## 4. Tests

- `steward.test.ts`, `steward-lifecycles.test.ts`, `heartbeat.test.ts`: gate table, fixed windows, 15-minute reflection once per quiet period, no daily caps, dedupe/cooldown, fail-closed silent, audit/model usage.
- `interaction.test.ts` / `live-workflows.test.ts`: compatibility PATCH of retired fields has no effect; backup restore preserves ui_prefs with heartbeat fields; preference-gate deletion path.
- `web.test.tsx` / `memory-autonomy.test.tsx` / `audit:ui`: Settings has only the two switches; no quiet-hours/daily-limit/heartbeat-count controls; desktop + mobile screenshots.
- E2E: heartbeat/attention/approval scenarios in the existing live suite and real-agent suite; approval and checkpoint candidates remain reachable under all retired settings.
