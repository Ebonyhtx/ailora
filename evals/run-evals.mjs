#!/usr/bin/env node
/**
 * Ailora deterministic runtime-contract eval runner (24 offline gates).
 *
 * Runs the same gates as `local-harness.mjs` directly in-process without network or LLM calls.
 * Each gate imports the real built server/protocol modules from `apps/server/dist` and
 * `packages/protocol/dist` and verifies one ADR-0123 Stage 0.2 / security / runtime invariant.
 */

import { gates } from './local-harness.mjs';

const cases = [
  {
    name: '01 Turn control: only explicit /stop (/cancel) and /pause leave direct conversation; retired /spark and /run are ordinary direct text',
    gate: 'turn_control',
    check: (r) =>
      r.spark_kind === 'direct' &&
      r.spark_has_intent === false &&
      r.run_kind === 'direct' &&
      r.stop_kind === 'stop' &&
      r.cancel_kind === 'stop' &&
      r.pause_kind === 'pause' &&
      r.ordinary_kind === 'direct',
  },
  {
    name: '02 Action receipt ledger records unforgeable ok/awaiting/failed receipts for converged ADR-0123 tools, skips dry-run/read-only actions, and drops legacy turn wrappers',
    gate: 'action_receipt_contract',
    check: (r) =>
      r.ok_receipt_attached === true &&
      r.awaiting_receipt_attached === true &&
      r.failed_receipt_attached === true &&
      r.dry_run_skipped === true &&
      r.list_subagents_skipped === true &&
      r.persisted_count_matches === true &&
      r.runtime_confirmation_removed === true &&
      r.direct_json_contract_removed === true,
  },
  {
    name: '03 Main converged toolset: exact 19 base / 20 max (+ deferred mcp), zero dual-registration/verifier tools, <= 5,000 fixed prefix token budget',
    gate: 'main_converged_toolset_and_prefix_budget',
    check: (r) =>
      r.total_active_tools === 33 &&
      r.zero_deprecated_tools === true &&
      r.zero_verifier_tools === true &&
      r.zero_legacy_tools === true &&
      r.main_base_count === 19 &&
      r.main_with_mcp_count === 20 &&
      r.shell_hidden_without_sandbox === true &&
      r.specialist_tools_excluded_from_main === true &&
      r.prefix_base_within_budget === true &&
      r.prefix_with_mcp_within_budget === true,
  },
  {
    name: '04 Subagent templates & schemas: strict spawn/send/manage schemas, depth <= 1, 4 specialist templates (research 7/8, worker 22/23, browser 8, email 4), custom subtraction & <= 1,200-token persona-free prefix',
    gate: 'subagent_templates_and_custom_boundary',
    check: (r) =>
      r.valid_spawn === true &&
      r.rejects_unknown_field === true &&
      r.rejects_empty_goal === true &&
      r.rejects_reserved_templates === true &&
      r.max_subagent_depth === 1 &&
      r.research_counts_ok === true &&
      r.worker_counts_ok === true &&
      r.browser_count_ok === true &&
      r.email_strict_least_privilege === true &&
      r.custom_subtracts_forbidden_and_keeps_send_message === true &&
      r.subagent_prefixes_lean_and_persona_free === true,
  },
  {
    name: '05 Main agent self-knowledge contract injects 7-principle working charter and reflects ADR-0123 converged tool/subagent model without legacy verifier/delegate copy',
    gate: 'prompt_charter_contract',
    check: (r) =>
      r.injected_in_agent_contract === true &&
      r.bans_meta_output === true &&
      r.living_plan_rule === true &&
      r.verify_with_instrument === true &&
      r.long_horizon_state === true &&
      r.truthful_reporting === true &&
      r.mentions_converged_subagent_and_delivery_contract === true &&
      r.zero_legacy_delegate_or_verifier_copy === true &&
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
    name: '08 Worker read stats, sandbox-hidden/unavailable shell with zero failed step, verifier role retired, and ADR-0124 public web_fetch auto-allow vs permission_mode=ask gating',
    gate: 'worker_read_stats_and_shell',
    check: (r) =>
      r.verifier_role_rejected === true &&
      r.shell_hidden_when_sandbox_unavailable === true &&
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
    name: '09 Adaptive 5-modality unified read: text/library://, PDF native vs fallback, image native vs openai_chat visual queue vs text-only, audio ASR, video contact sheet & traversal guard',
    gate: 'adaptive_multimodal_read_contract',
    check: (r) =>
      r.text_paged_ok === true &&
      r.library_uri_ok === true &&
      r.traversal_blocked === true &&
      r.pdf_native_ok === true &&
      r.pdf_fallback_ok === true &&
      r.image_native_anthropic_ok === true &&
      r.image_openai_chat_visual_queue_ok === true &&
      r.image_text_only_honest_ok === true &&
      r.image_vision_fallback_ok === true &&
      r.audio_local_asr_ok === true &&
      r.video_contact_sheet_vision_ok === true &&
      r.video_text_only_skipped_ok === true,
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
    name: '18 ADR-0124 retired proactive/heartbeat/personality switches normalize always-on while approval candidates stay capsules',
    gate: 'proactive_approval_exemption',
    check: (r) =>
      r.legacy_retired_switches_normalized_on === true &&
      r.ordinary_not_suppressed === true &&
      r.approval_capsule === true,
  },
  {
    name: '19 Four-lane decoupling: Lane 1 inbox priority/dedupe, Lane 2 interactive cap 6, Lane 3 priority=100 reminders & isolated Cron cap 2 (+ [NO_REPLY]), Lane 4 paused-run non-starvation',
    gate: 'four_lane_decoupling_contract',
    check: (r) =>
      r.constants_ok === true &&
      r.reminder_jumps_to_head === true &&
      r.inbox_dedupe_ok === true &&
      r.interactive_cap_enforced === true &&
      r.cron_lane_isolated_and_capped === true &&
      r.no_reply_suppressed === true &&
      r.paused_run_does_not_starve_reflection === true,
  },
  {
    name: '20 Fail-closed inbound_email taint isolation: strips memory/goals/plugins/mcp/save_skill/git, blocks present(kind=setup), blocks acp/a2a & cross-taint control, forces shell ask, blocks Steward claims, wraps untrusted email',
    gate: 'inbound_email_taint_isolation',
    check: (r) =>
      r.main_tools_stripped === true &&
      r.subagent_tools_stripped === true &&
      r.present_setup_blocked === true &&
      r.agent_loop_present_setup_blocked === true &&
      r.acp_a2a_blocked === true &&
      r.cross_taint_control_blocked === true &&
      r.shell_requires_ask_on_email === true &&
      r.steward_claims_skipped === true &&
      r.email_prompt_wrapped_untrusted === true,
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
    name: '22 Sole Presentation Exit, fork anti-400 tool sanitization (role=user, <= 16 msgs / <= 24,000 tok), explicit publish boundary, and SHA-256 ERR_FILE_CONFLICT',
    gate: 'sole_presentation_and_fork_anti400',
    check: (r) =>
      r.sole_presentation_zero_user_rows === true &&
      r.subagent_inbox_wakeup_and_agent_msg === true &&
      r.subagent_non_main_target_denied === true &&
      r.fork_user_aligned_and_bounded === true &&
      r.fork_zero_unknown_tool_calls === true &&
      r.fork_allowed_tool_preserved === true &&
      r.fork_secrets_redacted === true &&
      r.publish_rejects_scratch_and_publishes_deliverable === true &&
      r.fs_sha256_conflict_409 === true,
  },
  {
    name: '23 Active-turn openai_chat reasoning replay, 100% user-selected reasoning_effort (zero silent downgrade), 20m/64MiB stream OOM ceilings, and zero-false-positive degenerate detector',
    gate: 'same_turn_reasoning_and_degenerate_detector',
    check: (r) =>
      r.active_turn_reasoning_preserved === true &&
      r.prior_turn_reasoning_stripped === true &&
      r.cross_model_active_reasoning_stripped === true &&
      r.user_reasoning_effort_preserved_all_scenarios === true &&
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
