# ADR-0067 · Routine Source Prompt, Legacy Concepts and Operations Readiness

- **Status**: Accepted (2026-12-18); routine source prompt implemented 2026-12-18 (Phase 3.2–3.3); Phase 2 concept cleanup implemented 2026-12-19 (migration `0036`, user-approved recommended deletions); Phase 4/5 operations, restore drill, Docker integration and i18n guard implemented 2026-12-19 via ADR-0068
- **Scope**: Interaction / Orchestrator / Worker / DB / Backup / Protocol / Steward / Operations / Web UI / i18n / Docs / CI / Testing
- **Related**: ADR-0028/0029/0038/0054/0055/0056 (routines, steward, convergence), ADR-0060/0061/0062/0066

## 1. Context

Scheduled/agent commitments are created from a user message, but only the model-generated `intent` is stored (bounded by 400 chars at the tool, 4000 at API/checkpointer) and the user's original wording is lost/truncated. Several legacy concepts and data fields remain after convergence, some without visible UI. The operations surface lacks metrics/restore drills/Docker integration tests, and the web app still contains ~600 inline locale branches across 29 files with a fixed JS budget.

## 2. Decision

### 2.1 Routine original wording + model notes

- Migration `0033_routines_source_prompt.sql` adds `routines.source_text` (complete user message, no 400-char field limit) and `source_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL`; `config_json.intent` remains the model's supplemental note. Old rows with null `source_text` fall back to `intent`; no forced backfill.
- Remove field-level length truncation (`reminder_text.max(400)`, 400-char tool/schema mirrors) and silent 4000-char checkpointer truncation. Keep a **single request-level safety limit** defined and enforced consistently at HTTP body and tool schema boundaries; over-limit returns a validation error, never silent truncation. If model context requires a bounded copy, bound only the model-input copy with explicit audit; storage/details/expanded view preserve the full original.
- `manage_commitment`/routine setup card captures `source_text` from the current user turn (with `latestUserMessageText` fallback) and stores `intent` as model notes. `POST /api/routines`, setup params and detail responses include `source_text`/`source_message_id`; `PATCH` keeps original text read-only and permits updating model notes.
- UI separates "你当时说的原话" and "模型补充说明"; long original text renders collapsed with expand/copy and no lost characters. Worker brief distinguishes `user_request` (original) and `model_notes`; reminder paths no longer apply arbitrary 200/160-char truncation to the original. Backup/restore covers the new columns.

### 2.2 Per-concept cleanup boundary (Phase 2)

- Proposed cleanup per concept is approved individually only after inspection; no batch deletion of concepts users cannot feel/control without explicit per-item sign-off. First-phase behavior removal (ADR-0060) is independent of data/API deletion.
- Candidate items and handling: `focus_mode` (no UI; stop gating in Phase 1; API/schema/column removal only on explicit approval), `sparks` (default remove command/table/API/backup/SOP/outbox references with migration/backup compatibility, or provide a minimal complete UI — remove by default), `Preference Gate` (delete file/call/tests in Phase 1 per A10), `feedback debt`/`attention score` (stop affecting delivery in Phase 1; data/API cleanup only on approval), `evolution_proposals` (dead module/API removed; clean protocol enum/reset statements/docs; dropping table requires explicit decision), legacy residual fields (`spark_review` dead enum, `interruption_budget_daily`, alignment legacy keys, `trash_reminder_muted` without UI, `evolution.updated` enum).
- Keep: `dreaming.ts` light/REM consolidation, `alignment.ts` single source and memory endpoint, Capsule/Digest surfaces, personality proposals.
- **Housekeeping internal APIs stay**: no-UI operational/test endpoints (housekeeping run/jobs/route-metrics/entropy/handoffs/attention digest/look-candidates etc.) are retained as internal operations, not deleted; add authentication/documentation clarity and never expose them as user-facing controls.
- **Implementation note (2026-12-19)**: The user approved applying the recommended deletions. Migration `0036_phase2_concept_cleanup.sql` drops `sparks` and `evolution_proposals`; rebuilds `attention_queue` with only `approval`/`digest`/`run_alert` and removes `min_focus_mode`/`feedback`/`feedback_at`/`score`; rebuilds `user_state` as `id`/`timezone`/`locale`/`memory_paused`/`updated_at`; deletes the alignment/attention-feedback meta keys; and remaps historical `spark.updated`/`focus.updated`/`evolution.updated` rows to `settings.updated` so sync cursors stay continuous. Protocol enums (`FocusModeSchema`, `shouldSurfaceAttention`, `FOCUS_MIN_URGENCY`, retired event/outbox/notice values), `/api/focus-mode`, `/api/sparks*`, `/api/attention/:id/feedback`, `PATCH /api/settings.focus_mode`, web API/types/outbox branches, `/spark` control and `spark_captured` copy, `recordFeedback`/weights, sparks SOP/backup/reset/attention references were removed. New backups omit `sparks`, and legacy JSON/ZIP backups that still contain `sparks` restore by ignoring the retired field. Day-0 reset and `sop.library.triage` (now `steward.context.read`) were updated. `dreaming`, `alignment`, Capsule/Digest, personality proposals, housekeeping internal APIs, and `trash_reminder_muted` (actively used by recycle-bin mute cards) are retained.

### 2.3 C3, E2-1, vault/login-state, plugin and MCP boundaries

- `track_in_watch` defaults to `false`: `manage_commitment` no longer auto-creates or links a goal unless explicitly requested; prompts/handbook/tests updated; existing data not migrated.
- E2-1 reversible-write grants: implement framework first (grant model, destination binding, approval card, audit, Settings authorization entry) but default-deny/no production target until goal-level workspace roots are designed; do not loosen broker paths or redefine payment/delete/external-send red lines. Update ADR-0053 accordingly.
- Vault autofill managed-CDP only (ADR-0064); login-state second wave and no extension export (ADR-0065); plugin unification (ADR-0062) and elicitation retry with non-idempotent rejection (ADR-0063).

### 2.4 Operations, restore drill, Docker integration

- `/healthz` stays lightweight/public; add a single disk-threshold/statfs helper and fix `housekeeping.getWorkspaceStorageStats` DB path (`dataDir/data/ailora.db`); detailed operational metrics live behind authenticated `/api/system/health` or an env gate (decision in ADR-0066/implementation): disk usage/warn/crit, SQLite status, Litestream lag (`null`/`configured:false` when absent).
- Add `scripts/restore-drill.mjs`: temporary dir, optional Litestream restore, `PRAGMA integrity_check`, `foreign_key_check`, row counts for threads/claims/audit_logs, non-zero failure exit, `finally` cleanup, JSON summary without content; CI nightly/manual job (no secrets, pinned actions), docs/14 uses script.
- Docker true integration: build sandbox image and run broker tests in CI with `AILORA_REQUIRE_DOCKER_INTEGRATION=1` (skip becomes failure); no-secret workflow with SHA-pinned actions.

### 2.5 Full i18n cleanup, fixed JS budget

- Split `CopyBundle` by domain (settings/chat/collection/footprint/watch/errors), enforce ZH/EN key parity by types, converge helper copy (`formatCronHuman`, etc.); migrate all `isEn ?`/`locale === 'en-US'`/inline JSX Chinese/English to `copy.*`, keep an explicit exception allowlist until zero; structure `search-index` and `capability-labels`; add regression scanner/count and English render tests.
- **Do not raise the initial JS gzip budget** (stays 307,200 B); if copy growth hits the cap, split chunks/lazy-load first; if still over, stop and report rather than silently exceed or request a budget increase.

## 3. Consequences

- Original user wording survives scheduling, display, worker execution and backup; very long inputs are bounded only at request boundaries and model-input copies with explicit audit.
- Phase 2 cleanup stays per-item; internal operations survive while user-facing misleads disappear.
- Operations become verifiable through real CI jobs and a runnable restore drill; i18n cleanup is constrained by the existing budget.

## 4. Tests

- Routine: migration 0033/backup restore, >400 and >4000-char original full-flow (tool→routine→scheduler→worker brief→reminder/detail/expand), request-limit validation error, deleted source message leaves `source_text` intact and nulls reference; UI collapse/expand.
- Cleanup: per-item deletion tests with backup/migration compatibility; retained Dreaming/Alignment/Capsule-Digest/Personality tests; housekeeping internal APIs auth/docs tests.
- C3 default-off tests; E2-1 framework deny-all/binding/revocation/red-line tests.
- Operations: restore-drill self-test/bad DB rejection/cleanup/FK check; Docker integration required-mode job; health/disk/litestream tests; docs checks.
- i18n: scanner baseline to zero/allowlist, ZH/EN parity, English rendering of Settings tabs/cards/cards/errors, `audit:ui --strict` screenshots, JS gzip check within 307,200 B.
