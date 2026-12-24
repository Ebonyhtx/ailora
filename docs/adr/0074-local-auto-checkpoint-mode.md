# ADR-0074: Opt-in Auto Mode for Local Non-Side-Effect Checkpoints

- **Status**: Superseded in part by ADR-0083 (2026-12-24); historical record of the retired opt-in preference
- **Date**: 2026-12-22
- **Domains**: Config / Orchestrator / Worker / Interaction / Backup / Web UI / Docs / Testing
- **Amends**: ADR-0050 (optional opt-in auto-pass for local non-side-effect checkpoints), ADR-0051 (delivery gate honors `auto_approve_local_checkpoints` when `!externalCommitment`; guidance avoids duplicate `aesthetic` checkpoint declarations)
- **Amended by**: ADR-0083 (superseded in part: `auto_approve_local_checkpoints` preference/field/UI/runtime read removed; pure local no-human-judgment delivery auto-delivers unconditionally while criteria/declared/subjective/artifact human gates stay manual)

- **Related**: ADR-0025, ADR-0060, ADR-0069

## Context

Building three local interactive HTML apps in parallel produced six human checkpoint cards (two per app: a declared `aesthetic` review checkpoint plus the pipeline's `delivery:<fingerprint>` checkpoint containing the same subjective criteria), even though none of the runs spent money, deleted data, sent external messages, or made external commitments. Users want an explicit opt-in Auto switch under `设置 → 分寸` to cut repetitive local confirmations without weakening any safety red line.

## Decision

1. **Opt-in preference (`ui_prefs_v1.auto_approve_local_checkpoints`, default `false`)**:
   - Added to `SettingsPatchSchema`, `UiPrefsSchema`, `RestoredUiPrefsSchema`, and web `UiPrefs`, persisted through `PATCH /api/settings` and included in backup/restore.
   - Read via `isLocalAutoCheckpointEnabled(db)` in `apps/server/src/config/system-meta.ts` (fails closed to `false` when absent or corrupt).
   - Exposed under `设置 → 分寸` as `自动放行本地确认` / `Auto-approve local checks` with second confirmation (`SettingsConfirmDialog`) in both directions and rollback on save failure.

2. **Strict allowlist and hard red lines**:
   - `AUTO_APPROVE_LOCAL_CHECKPOINT_KINDS` is closed to `'plan' | 'aesthetic' | 'delivery'`.
   - When `auto_approve_local_checkpoints === true` and `external_commitment !== true` and there is no `spend`/payment payload:
     - `resolveHumanDeliveryGate` skips those declared local kinds and the pipeline `delivery:<fingerprint>` gate, returning `{ kind: 'auto_approved', autoApprovedKeys }`.
     - Worker `request_human_checkpoint` checks `runHasExternalCommitment(db, runId)` (fails closed to `true` on missing row, legacy/current external route or rule markers, or parse error) and skips those local kinds only when the run has no prior `human_checkpoints` row for that key (or latest null-key same-kind row) or that latest row is `cancelled`; prior non-cancelled decisions (`pending`/`approved`/`changes_requested`/`rejected`) are never overridden, returning `{ ok: true, auto_approved: true, status: 'auto_approved' }` only on an allowed automatic pass.
   - **Never auto-passed**: `approval/` gateway actions (payments, purchases, external sends/emails, irreversible deletes, vault/credentials, browser send/delete/payment, capability/reversible-write grants, package installs), `external_commitment` runs (`R-EVAL-EXT-01`), `spend`, `direction`, and `custom` checkpoints, `present_question` / MCP elicitation slips, Layer 0 carrier floor checks, and Clean-Room Evaluator checks.

3. **Honest audit & evidence trail**:
   - Auto-passed gates never fabricate a fake `status = 'approved'` row in `human_checkpoints`.
   - Every auto-pass appends an `audit_logs` record (`action: 'checkpoint.auto_passed'`, `actor: 'policy:ui_prefs_v1'`, `reason: 'auto_approve_local_checkpoints'`) including both `auto_approved` and `satisfied` gate paths; worker-side repeated identical replayed requests are deduplicated by request fingerprint while distinct checkpoints are not merged (after a cancelled row, an audit older than the cancellation is refreshed once and later identical replays stay deduplicated).
   - Pure auto passes with no human approval record honest evidence `{ check_id: 'human.checkpoint', kind: 'human', status: 'not_applicable', summary_ref: 'auto_approved_by_user_pref' }`; mixed manual + auto runs preserve the real approved checkpoint IDs in `checkpoint_refs`, record `human.checkpoint` `status: 'passed'` with the real `evidence_ref`, and list `approved_checkpoint_ids` in the auto-pass audit.

4. **Prompt de-duplication**:
   - Main agent prompts (`agent-core.ts`, `tools.ts`, `self-handbook.ts`) clarify not to duplicate the same local aesthetic review in both `human_judgment_criteria` and `human_checkpoints`, removing redundant double cards even when Auto mode is off.

## Consequences

- Default behavior is unchanged (`false`).
- Users who turn Auto mode on stop seeing repetitive local aesthetic/delivery confirmation cards while every real-risk approval, external commitment, spend gate, and user choice prompt still pauses cleanly.
