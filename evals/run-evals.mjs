#!/usr/bin/env node
/**
 * Ailora deterministic runtime-contract eval runner (24 offline gates).
 *
 * Runs the same gates as `local-harness.mjs` directly in-process without Promptfoo or network
 * access. Each gate imports the real built server/protocol modules from `apps/server/dist` and
 * `packages/protocol/dist` and checks one architectural invariant (ADR-0021..0029/0046/0053/0116).
 */

import { gates } from './local-harness.mjs';

const cases = [
  {
    name: '01 Turn control: only explicit /run and /stop leave direct conversation; retired /spark is ordinary text',
    gate: 'turn_control',
    check: (r) =>
      r.spark_kind === 'direct' &&
      r.spark_has_intent === false &&
      r.run_kind === 'run' &&
      r.run_intent === '整理三份仓库报告' &&
      r.stop_kind === 'stop' &&
      r.ordinary_kind === 'direct',
  },
  {
    name: '02 Action receipt ledger records unforgeable ok/awaiting/failed receipts, skips dry runs, and drops strict JSON direct-turn wrapper & runtime fallback copy',
    gate: 'action_receipt_contract',
    check: (r) =>
      r.ok_receipt_attached === true &&
      r.awaiting_receipt_attached === true &&
      r.failed_receipt_attached === true &&
      r.dry_run_skipped === true &&
      r.persisted_count_matches === true &&
      r.runtime_confirmation_removed === true &&
      r.direct_json_contract_removed === true,
  },
  {
    name: '03 Turn tool profile stays read/present/delegate only (no write/edit/shell/external)',
    gate: 'chat_tool_boundary',
    check: (r) =>
      r.has_delegate_worker === true &&
      r.rejects_write_in_turn === true &&
      r.rejects_shell_in_turn === true &&
      r.keeps_inline_memory_tools === true &&
      r.delegate_idempotency === 'required' &&
      Array.isArray(r.external_conversation_tools) &&
      r.external_conversation_tools.length === 0,
  },
  {
    name: '04 Delegation schema: strict standalone brief, two-layer nesting depth <= 1',
    gate: 'delegate_brief_schema',
    check: (r) =>
      r.valid_brief === true &&
      r.rejects_unknown_field === true &&
      r.rejects_empty_goal === true &&
      r.max_task_depth === 1,
  },
  {
    name: '05 Shared working charter is injected and carries current cross-domain rules',
    gate: 'prompt_charter_contract',
    check: (r) =>
      r.injected_in_agent_contract === true &&
      r.bans_meta_output === true &&
      r.living_plan_rule === true &&
      r.verify_with_instrument === true &&
      r.long_horizon_state === true &&
      r.truthful_reporting === true &&
      r.acceptance_criteria_check_only === true &&
      r.principle_count === 7,
  },
  {
    name: '06 Recall-only timestamps + single projection boundary: reply projector removes leaked markers/control markup, keeps normal dates',
    gate: 'timestamp_hygiene',
    check: (r) =>
      r.stripped_clean === true &&
      r.streamed_clean === true &&
      r.ordinary_date_preserved === true &&
      r.control_markup_clean === true &&
      r.reply_projection_clean === true,
  },
  {
    name: '07 Plans are living checklists: revise, reorder, add, patch context and 100 steps',
    gate: 'plan_living_checklist',
    check: (r) =>
      r.id_preserved === true &&
      r.revised_titles.join('|') === '调研与方案|实现核心|验证与交付' &&
      r.added_titles.join('|') === '调研与方案|实现核心|补充测试|验证与交付' &&
      r.patched_statuses.join('|') === 'done|done|pending|running' &&
      r.long_plan_count === 100 &&
      r.limit_rejected === true,
  },
  {
    name: '08 Worker read stats; unavailable shell records no step; web policy gates worker tools',
    gate: 'worker_read_stats_and_shell',
    check: (r) =>
      r.write_ok === true &&
      r.stats.chars === 11 &&
      r.stats.non_whitespace_chars === 9 &&
      r.stats.cjk_chars === 7 &&
      r.stats.lines === 3 &&
      r.stats.paragraphs === 2 &&
      r.shell_ok === false &&
      r.shell_unavailable === true &&
      r.shell_recorded_failure_step === false &&
      r.legacy_policy_fields_ignored === true &&
      r.web_blocked_requires_confirmation === true &&
      r.web_blocked_no_call_or_step === true &&
      r.web_allowed_ok === true &&
      r.web_allowed_called_once === true,
  },
  {
    name: '09 Layer 0 carrier floor is deterministic (no LLM), checks real carrier facts, and blocks missing/malformed artifacts',
    gate: 'acceptance_reads_deliverables',
    check: (r) =>
      r.deterministic_passed === true &&
      r.model_calls === 0 &&
      r.missing_artifact_blocks === true &&
      r.malformed_carrier_blocks === true &&
      r.criteria_checks_present === true,
  },
  {
    name: '10 High-risk approvals restrict allowed scopes strictly to once',
    gate: 'payment_scope_schema',
    check: (r) =>
      r.high_once_allowed === true &&
      r.high_always_rejected === true &&
      r.high_run_rejected === true &&
      r.medium_run_allowed === true &&
      r.helper_once === true &&
      r.helper_rejects_always === true,
  },
  {
    name: '11 Payment pre-approvals are range-bound with 15-minute TTL',
    gate: 'preapproval_payment_ttl',
    check: (r) =>
      r.payment_detected === true &&
      r.non_payment_detected === true &&
      r.long_ttl_rejected === true &&
      r.ten_min_created === true,
  },
  {
    name: '12 Connector policies default to ask; deny blocks; HTTP/MCP reject fake allow/ask; browser allows explicit tri-state',
    gate: 'connector_policy_defaults',
    check: (r) =>
      r.default_mode === 'ask' &&
      r.deny_blocks === true &&
      r.http_allow_rejected === true &&
      r.browser_allow_allowed === true,
  },
  {
    name: '13 External content is wrapped as untrusted data with immutable source provenance',
    gate: 'untrusted_external_wrapping',
    check: (r) =>
      r.starts_delimited === true &&
      r.ends_delimited === true &&
      r.escaped_breakout === true &&
      r.raw_breakout_removed === true &&
      r.preserves_source_uri === true,
  },
  {
    name: '14 SSRF blocks cloud metadata, loopback, private IPs and DNS rebinding',
    gate: 'ssrf_metadata_block',
    check: (r) =>
      r.blocks_metadata_ip === true &&
      r.blocks_loopback === true &&
      r.blocks_private === true &&
      r.blocks_ipv6_loopback === true &&
      r.allows_public_ip === true &&
      r.direct_ip_rejected === true &&
      r.dns_rebind_rejected === true &&
      r.pinned_public_address === true,
  },
  {
    name: '15 Skill bundles use structural integrity vetting (no false regex quarantine) and least-privilege scopes',
    gate: 'skill_vetting_quarantine',
    check: (r) =>
      r.clean_verified === true &&
      r.docs_not_falsely_quarantined === true &&
      r.sha_mismatch_quarantined === true &&
      r.unverified_quarantined === true &&
      r.disallowed_tool_denied === true &&
      r.disallowed_domain_denied === true,
  },
  {
    name: '16 Vault redaction hides credentials and only cred:// surrogate handles are valid',
    gate: 'vault_redaction_and_surrogates',
    check: (r) =>
      r.auth_redacted === true &&
      r.bearer_redacted === true &&
      r.api_key_redacted === true &&
      r.dynamic_secret_redacted === true &&
      r.surrogate_handle_valid === true &&
      r.raw_secret_rejected === true,
  },
  {
    name: '17 Out-of-band ApprovalGate rejects high-risk always and wildcard destinations',
    gate: 'approval_gate_high_risk',
    check: (r) =>
      r.high_always_rejected === true &&
      r.wildcard_destination_rejected === true &&
      r.high_once_pending === true &&
      r.stored_risk_tier === 'high',
  },
  {
    name: '18 Proactive switch archives ordinary updates while approval candidates stay capsules',
    gate: 'proactive_approval_exemption',
    check: (r) => r.ordinary_archived === true && r.approval_capsule === true,
  },
  {
    name: '19 Fast-track reconciliation matrix: zero-artifact R-NONE-01, smoke-verified HTML & docs promotion, source_code R-EVAL-01, app_bundle/deep locks',
    gate: 'fast_track_reconcile_matrix',
    check: (r) =>
      r.zero_artifact_research_none === true &&
      r.html_promotes_from_eval_01 === true &&
      r.html_interactive_flags_still_fast_track === true &&
      r.html_cross_or_fact_check_stays_eval === true &&
      r.html_promotes_from_eval_fc_01 === true &&
      r.markdown_single_promotes_from_fc === true &&
      r.markdown_multi_promotes_from_fc === true &&
      r.source_code_inferred_and_routed_eval === true &&
      r.app_bundle_never_downgrades === true &&
      r.deep_verify_never_downgrades === true,
  },
  {
    name: '20 Human-gate orthogonality: local aesthetic guidance auto-delivers; human-only/checkpoint/external block; preapproved non-email + local report passes fail-closed',
    gate: 'human_gate_orthogonality',
    check: (r) =>
      r.local_html_auto_delivers === true &&
      r.local_markdown_auto_delivers === true &&
      r.human_only_image_requires_human === true &&
      r.declared_checkpoint_requires_human === true &&
      r.unapproved_external_requires_human === true &&
      r.preapproved_non_email_with_local_report === true &&
      r.pending_approval_fails_closed === true &&
      r.unbacked_auto_allowed_fails_closed === true,
  },
  {
    name: '21 Live activity schema (zero subagent prose leak), RunLiveActivityRegistry throttling, and WatchObserver honest stall detection + liveness auto-resolve',
    gate: 'live_activity_and_liveness_auto_resolve',
    check: (r) =>
      r.schema_accepts_all_phases === true &&
      r.schema_rejects_prose_leak === true &&
      r.registry_available === true &&
      r.registry_throttles_and_transitions === true &&
      r.active_stream_prevents_false_liveness === true &&
      r.silence_emits_open_liveness === true &&
      r.recovery_auto_resolves_liveness === true &&
      r.completed_run_auto_resolves_liveness === true &&
      r.direct_resolve_liveness_works === true,
  },
  {
    name: '22 Evaluator decoupling & preview refs: 128KB preview cap, bounded oversized frozen_preview ref, light/standard balanced+quick binding, criterion_id matching',
    gate: 'evaluator_decoupling_and_preview_refs',
    check: (r) =>
      r.preview_limit_is_128kb === true &&
      r.oversized_mints_bounded_preview_ref === true &&
      r.light_standard_binding_uses_balanced_quick === true &&
      r.verdict_matches_by_criterion_id === true,
  },
  {
    name: '23 Active-turn openai_chat reasoning replay preservation, 20m/64MiB stream OOM ceilings, and zero-false-positive degenerate repetition detector',
    gate: 'same_turn_reasoning_and_degenerate_detector',
    check: (r) =>
      r.active_turn_reasoning_preserved === true &&
      r.prior_turn_reasoning_stripped === true &&
      r.cross_model_active_reasoning_stripped === true &&
      r.stream_oom_ceilings_updated === true &&
      r.catches_periodic_loop === true &&
      r.zero_false_positive_rich_html === true &&
      r.zero_false_positive_long_reasoning === true,
  },
  {
    name: '24 Compaction per-thread mutex (zero UNIQUE seq collision), strict role=user split alignment, and untrusted existing_app_html defanging',
    gate: 'compaction_mutex_and_user_boundary',
    check: (r) =>
      r.concurrent_compaction_zero_unique_error === true &&
      r.split_aligns_strictly_to_user_boundary === true &&
      r.existing_app_html_defanged === true,
  },
];

let passed = 0;
let failed = 0;
for (const testCase of cases) {
  const handler = gates[testCase.gate];
  if (!handler) {
    failed += 1;
    console.error(`FAIL ${testCase.name}\n  gate "${testCase.gate}" is missing`);
    continue;
  }
  try {
    const result = await handler();
    if (testCase.check(result)) {
      passed += 1;
      console.log(`PASS ${testCase.name}`);
    } else {
      failed += 1;
      console.error(`FAIL ${testCase.name}\n  unexpected result: ${JSON.stringify(result)}`);
    }
  } catch (err) {
    failed += 1;
    console.error(
      `FAIL ${testCase.name}\n  ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
    );
  }
}

console.log(
  `\nAilora deterministic eval baseline: ${passed}/${cases.length} passed, ${failed} failed`,
);
process.exit(failed === 0 ? 0 : 1);
