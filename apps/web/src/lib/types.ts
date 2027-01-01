import type {
  AppDeclaredAction,
  AppIconSpec,
  AutonomyGrantView,
  AutonomyOffer,
  BuiltinSubagentTemplate,
  ContentBlock,
  DecisionPortConfig,
  DeliveryIntent,
  InteractionQuestion,
  MessageReceipt,
  PermissionActivityView,
  PresenceState,
  RunActivityPhase,
  RunLiveActivity,
  SubagentTemplateModelOverride,
  SubagentTemplateOverridesMap,
  WorkerAdapterKind,
} from '@ailora/protocol';

export type { AppDeclaredAction, AppIconSpec, RunActivityPhase, RunLiveActivity };

export type {
  AutonomyGrantView,
  AutonomyOffer,
  BuiltinSubagentTemplate,
  ContentBlock,
  DecisionPortConfig,
  DeliveryIntent,
  InteractionQuestion,
  MessageReceipt,
  PermissionActivityView,
  SubagentTemplateModelOverride,
  SubagentTemplateOverridesMap,
  WorkerAdapterKind,
};

export type LocaleCode = 'zh-CN' | 'en-US';
export type WorkspaceView = 'dialogue' | 'watch' | 'collection' | 'mailbox' | 'browser';
export type CompanionTab = 'tracks' | 'requests' | 'personality' | 'browser';
export type ThreadViewFilter = 'active' | 'archived';

export interface ThreadRecord {
  readonly id: string;
  readonly kind: 'main' | 'branch';
  readonly title: string;
  readonly parent_thread_id: string | null;
  readonly parent_message_id: string | null;
  readonly pinned: number;
  readonly archived_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface SlipOption {
  readonly id: string;
  readonly label: string;
  readonly note?: string | undefined;
}

export type CheckpointEvidenceKind =
  'file' | 'image' | 'video' | 'audio' | 'pdf' | 'document' | 'link' | 'text';

export interface CheckpointEvidenceRef {
  readonly kind: CheckpointEvidenceKind;
  readonly title: string;
  readonly library_item_id?: string | undefined;
  readonly path_ref?: string | undefined;
  readonly mime_type?: string | undefined;
  readonly bytes?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly duration_ms?: number | undefined;
  readonly note?: string | undefined;
  readonly text?: string | undefined;
}

export interface CheckpointSpend {
  readonly amount?: number | undefined;
  readonly currency?: string | undefined;
  readonly balance_text?: string | undefined;
  readonly quote_ref?: string | undefined;
  readonly target?: string | undefined;
}

export interface CheckpointPaymentApproval {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly impact_summary: string;
  readonly risk_tier?: string | undefined;
  readonly scope?: string | undefined;
  readonly ttl_minutes?: number | undefined;
}

export interface HumanCheckpointRecord {
  readonly id: string;
  readonly run_id: string;
  readonly thread_id: string;
  readonly card_message_id?: string | undefined;
  readonly checkpoint_key: string | null;
  readonly kind: 'plan' | 'direction' | 'aesthetic' | 'spend' | 'delivery' | 'custom';
  readonly title: string;
  readonly prompt: string;
  readonly evidence: readonly CheckpointEvidenceRef[];
  readonly allow_comment: boolean;
  readonly status: 'pending' | 'approved' | 'changes_requested' | 'rejected' | 'cancelled';
  readonly decision_comment?: string | null | undefined;
  readonly decided_by_device_id?: string | null | undefined;
  readonly decided_at?: string | null | undefined;
  readonly consumed_at?: string | null | undefined;
  readonly spend?: CheckpointSpend | undefined;
  readonly spend_fingerprint?: string | null | undefined;
  readonly linked_approval_id?: string | null | undefined;
  readonly injected_at?: string | null | undefined;
  readonly created_at: string;
  readonly updated_at: string;
  readonly merged_payment?: boolean | undefined;
  readonly payment_request?:
    | {
        readonly connector: string;
        readonly destination: string;
        readonly use_case: string;
        readonly impact_summary: string;
        readonly script_preview?: string | undefined;
        readonly risk_tier: string;
        readonly allowed_scopes?: readonly string[] | undefined;
      }
    | undefined;
  readonly payment_approval?: CheckpointPaymentApproval | null | undefined;
}

export interface RunApprovalSummary {
  readonly id: string;
  readonly run_id: string;
  readonly status: 'pending' | 'approved' | 'denied' | 'expired';
  readonly scope: 'once' | 'run' | 'always';
  readonly risk_tier: 'low' | 'medium' | 'high';
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly impact_summary: string;
  readonly action_summary?: string | undefined;
  readonly risk_reason?: string | undefined;
  readonly body_source?: string | undefined;
  readonly tainted?: boolean | undefined;
  readonly content_source?: string | undefined;
  readonly taint_warning?: string | undefined;
  readonly expires_at: string | null;
  readonly decided_at?: string | null | undefined;
  readonly dismissed_at?: string | null | undefined;
  readonly dismissed_by_device_id?: string | null | undefined;
  readonly checkpoint_id?: string | null | undefined;
  readonly spend_fingerprint?: string | null | undefined;
  readonly reissued_from_approval_id?: string | null | undefined;
  readonly autonomy_offers?: readonly AutonomyOffer[] | undefined;
  readonly created_at: string;
}

export interface EmailSetupPrefillRecord {
  readonly provider?: 'resend' | 'agentmail' | 'smtp' | undefined;
  readonly address?: string | undefined;
  readonly display_name?: string | undefined;
  readonly bound_owner_emails?: readonly string[] | undefined;
  readonly inbound_enabled?: boolean | undefined;
  readonly smtp_host?: string | undefined;
  readonly smtp_port?: number | undefined;
  readonly secure?: boolean | undefined;
  readonly username?: string | undefined;
}

export interface ExternalAgentSetupPrefillRecord {
  readonly agent_id?: 'claude-code' | 'codex' | 'gemini' | 'agy' | 'opencode' | undefined;
  readonly note?: string | undefined;
}

export interface EphemeralSlipPayload {
  readonly kind:
    | 'choice'
    | 'multi'
    | 'theme'
    | 'approval'
    | 'question'
    | 'form'
    | 'reminder'
    | 'card'
    | 'browser_session'
    | 'proposal'
    | 'routine_setup'
    | 'plugin_setup'
    | 'plugin_component_approval'
    | 'email_setup'
    | 'external_agent_setup'
    | 'checkpoint';
  readonly id: string;
  readonly card_id?: string | undefined;
  readonly title?: string | undefined;
  readonly prompt?: string | undefined;
  readonly proposal_id?: string | undefined;
  readonly doc_key?: 'IDENTITY.md' | 'SOUL.md' | 'USER.md' | undefined;
  readonly doc_label?: string | undefined;
  readonly diff_md?: string | undefined;
  readonly options?: readonly SlipOption[] | undefined;
  readonly questions?: readonly InteractionQuestion[] | undefined;
  readonly blocks_presence?: boolean | undefined;
  readonly approval_id?: string | undefined;
  readonly connector?: string | undefined;
  readonly destination?: string | undefined;
  readonly routine_id?: string | null | undefined;
  readonly autonomy_offers?: readonly AutonomyOffer[] | undefined;
  readonly use_case?: string | undefined;
  readonly cron_expr?: string | undefined;
  readonly routine_kind?: string | undefined;
  readonly worker_adapter?: string | undefined;
  readonly target_agent?: string | undefined;
  readonly risk_tier?: 'low' | 'medium' | 'high' | undefined;
  readonly scope?: 'once' | 'run' | 'always' | undefined;
  readonly expires_at?: string | undefined;
  readonly session_id?: string | undefined;
  readonly site?: string | undefined;
  readonly url?: string | undefined;
  readonly provider?: string | undefined;
  readonly card_state?: 'browsing' | 'waiting_for_you' | 'paused' | 'ended' | undefined;
  readonly pause_reason?: string | null | undefined;
  readonly run_id?: string | null | undefined;
  readonly status?:
    | 'pending'
    | 'approved'
    | 'changes_requested'
    | 'denied'
    | 'expired'
    | 'resolved'
    | 'answered'
    | 'dismissed'
    | 'live'
    | 'ended'
    | 'rejected'
    | 'cancelled'
    | 'stale'
    | undefined;
  readonly action_summary?: string | undefined;
  readonly risk_reason?: string | undefined;
  readonly body_source?: string | undefined;
  readonly tainted?: boolean | undefined;
  readonly content_source?: string | undefined;
  readonly taint_warning?: string | undefined;
  readonly approval_status?: string | undefined;
  readonly approved_at?: string | null | undefined;
  readonly decided_at?: string | null | undefined;
  readonly dismissed_at?: string | null | undefined;
  readonly dismissed_by_device_id?: string | null | undefined;
  readonly reissued_from_approval_id?: string | null | undefined;
  readonly checkpoint_id?: string | undefined;
  readonly checkpoint_kind?:
    'plan' | 'direction' | 'aesthetic' | 'spend' | 'delivery' | 'custom' | undefined;
  readonly checkpoint_key?: string | null | undefined;
  readonly evidence?: readonly CheckpointEvidenceRef[] | undefined;
  readonly allow_comment?: boolean | undefined;
  readonly spend?: CheckpointSpend | undefined;
  readonly spend_fingerprint?: string | null | undefined;
  readonly merged_payment?: boolean | undefined;
  readonly payment_approval?: CheckpointPaymentApproval | null | undefined;
  readonly payment_reconfirm?: boolean | undefined;
  readonly previous_approval_id?: string | null | undefined;
  readonly created_at?: string | undefined;
  readonly elicitation?: ElicitationPayload | null | undefined;
  readonly setup_email?: EmailSetupPrefillRecord | undefined;
  readonly setup_external_agent?: ExternalAgentSetupPrefillRecord | undefined;
}

export type BrowserProviderKind =
  'server-headless' | 'extension-tab' | 'mobile-viewer' | 'local-headed';

export interface BrowserSessionRecord {
  readonly id: string;
  readonly run_id: string | null;
  readonly thread_id: string | null;
  readonly provider: BrowserProviderKind;
  readonly state: 'starting' | 'agent_control' | 'user_takeover' | 'paused' | 'closed';
  readonly pause_reason: string | null;
  readonly url: string;
  readonly title: string;
  readonly site: string;
  readonly allowed_domains: readonly string[];
  readonly profile_key: string | null;
  readonly control_actor: 'agent' | 'user';
  readonly tab_id: string | null;
  readonly card_id: string | null;
  readonly card_message_id: string | null;
  readonly last_screenshot_path: string | null;
  readonly created_at: string;
  readonly last_activity_at: string;
  readonly ended_at: string | null;
  readonly end_reason: string | null;
  readonly updated_at: string;
}

export interface BrowserTabInfo {
  readonly index: number;
  readonly url: string;
  readonly title: string;
  readonly active: boolean;
}

export interface BrowserSiteStateRecord {
  readonly id: string;
  readonly origin: string;
  readonly site_label: string;
  readonly cookie_count: number;
  readonly expires_at: string | null;
  readonly last_used_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface BrowserBridgeGrantRecord {
  readonly id: string;
  readonly token_id: string;
  readonly tab_id: string;
  readonly origin: string;
  readonly title: string;
  readonly granted_at: string;
  readonly connected: boolean;
}

export interface BrowserBridgeTokenRecord {
  readonly id: string;
  readonly label: string;
  readonly expires_at: string;
  readonly last_used_at: string | null;
  readonly created_at: string;
  readonly connected: boolean;
}

export interface BrowserBridgeStatusPayload {
  readonly grants: readonly BrowserBridgeGrantRecord[];
  readonly tokens: readonly BrowserBridgeTokenRecord[];
}

export interface BrowserBridgePairResponse {
  readonly id: string;
  readonly label: string;
  readonly token: string;
  readonly expires_at: string;
  readonly ws_path: '/browser-bridge';
}

export interface BrowserSessionEventRecord {
  readonly id: string;
  readonly session_id: string;
  readonly actor: 'agent' | 'user' | 'system';
  readonly action: string;
  readonly url: string | null;
  readonly ok: number;
  readonly detail_json: string;
  readonly created_at: string;
}

export interface MessageAttachmentRef {
  readonly library_item_id: string;
  readonly title: string;
  readonly mime_type: string;
  readonly artifact_kind: string;
  readonly bytes: number;
}

export interface MessageQuote {
  readonly message_id?: string | undefined;
  readonly role: 'user' | 'ailora';
  readonly excerpt: string;
}

export interface MessageRecord {
  readonly id: string;
  readonly thread_id: string;
  readonly role: 'user' | 'ailora' | 'card';
  readonly content_json: string;
  readonly client_mutation_id: string | null;
  readonly run_id: string | null;
  readonly unread: number;
  readonly created_at: string;
  readonly pending_sync?: boolean | undefined;
  readonly sync_status?: 'pending' | 'failed' | undefined;
  readonly sync_error?: string | undefined;
}

export interface ActiveStreamSnapshot {
  readonly stream_id: string;
  readonly text: string;
  readonly started_at: string;
}

export type ComposerContextRefKind =
  'library' | 'board' | 'goal' | 'commitment' | 'file' | 'snippet' | 'link';

export interface ComposerContextRef {
  readonly id: string;
  readonly kind: ComposerContextRefKind;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly content?: string | undefined;
  readonly url?: string | undefined;
  readonly library_item_id?: string | undefined;
  readonly board_id?: string | undefined;
  readonly path?: string | undefined;
}

export type GoalDerivedStatus =
  | 'running'
  | 'awaiting_approval'
  | 'awaiting_user'
  | 'scheduled'
  | 'paused'
  | 'active'
  | 'done'
  | 'archived';

export interface GoalCurrentState {
  readonly code:
    | 'needs_action'
    | 'new_information'
    | 'in_progress'
    | 'scheduled'
    | 'paused'
    | 'idle'
    | 'done'
    | 'archived';
  readonly label_zh: string;
  readonly label_en: string;
  readonly reason_zh: string;
  readonly reason_en: string;
  readonly attention: 'needs_action' | 'new_information' | 'none';
  readonly provenance: {
    readonly source: 'run' | 'routine' | 'output' | 'goal' | 'attention' | 'handoff';
    readonly ref_id: string | null;
    readonly at: string | null;
  };
}

export interface GoalRecord {
  readonly id: string;
  readonly kind: 'tracker' | 'goal';
  readonly parent_id: string | null;
  readonly title: string;
  readonly subtitle: string | null;
  readonly notes_md?: string | null | undefined;
  readonly status: 'active' | 'done' | 'archived';
  readonly thread_id?: string | undefined;
  readonly workspace_thread_id?: string | null | undefined;
  readonly derived_status?: GoalDerivedStatus | undefined;
  readonly next_run_at?: string | null | undefined;
  readonly routine_count?: number | undefined;
  readonly active_routine_count?: number | undefined;
  readonly last_activity_at?: string | null | undefined;
  readonly current_state?: GoalCurrentState | undefined;
  readonly evaluated_at?: string | undefined;
  readonly closed_routine_ids?: readonly string[] | undefined;
  readonly reopened_routine_ids?: readonly string[] | undefined;
  readonly updated_at: string;
}

export interface GoalDeleteImpact {
  readonly goal_id: string;
  readonly goal_ids: readonly string[];
  readonly routine_count: number;
  readonly routines: readonly {
    readonly id: string;
    readonly title: string;
    readonly enabled: number;
    readonly closed_by_goal: boolean;
  }[];
}

export interface PreapprovalItem {
  readonly id: string;
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly merchant: string | null;
  readonly max_amount_usd: number | null;
  readonly currency: string;
  readonly constraints: Record<string, unknown>;
  readonly expires_at: string;
  readonly granted_by_device_id: string | null;
  readonly revoked_at: string | null;
  readonly created_at: string;
  readonly routine_id?: string | null | undefined;
  readonly max_actions?: number | null | undefined;
  readonly used_count?: number | undefined;
}

export interface AuthorizationListResponse {
  readonly items: readonly AutonomyGrantView[];
  readonly recent_activity?: readonly PermissionActivityView[] | undefined;
}

export interface RunPermissionSummary {
  readonly auto: number;
  readonly asked: number;
  readonly granted: number;
  readonly events: readonly PermissionActivityView[];
}

export interface ApprovalItem {
  readonly id: string;
  readonly run_id: string;
  readonly card_message_id: string;
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly impact_summary: string;
  readonly script_preview: string | null;
  readonly scope: 'once' | 'run' | 'always';
  readonly risk_tier: 'low' | 'medium' | 'high';
  readonly status: 'pending' | 'approved' | 'denied' | 'expired';
  readonly expires_at: string | null;
  readonly decided_at: string | null;
  readonly created_at: string;
}

export interface RunWorker {
  readonly id: string;
  readonly label: string;
  readonly role: string;
  readonly run_id: string;
  readonly status: string;
  readonly title: string;
}

export interface RunPlanSummary {
  readonly total: number;
  readonly done: number;
  readonly running: number;
  readonly failed: number;
  readonly blocked: number;
  readonly skipped: number;
  readonly pending: number;
  readonly current_step_id: string | null;
  readonly current_step_title: string | null;
  readonly percent: number;
}

export interface ProjectedEvidence {
  readonly id: string;
  readonly step_index: number;
  readonly name: string;
  readonly capability: string;
  readonly tool_name: string | null;
  readonly status: string;
  readonly detail_md: string | null;
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly worker_id: string | null;
  readonly worker_label: string | null;
  readonly approval_state: string | null;
  readonly output_ref: string | null;
}

export interface ProjectedPlanStep {
  readonly id: string;
  readonly seq: number;
  readonly title: string;
  readonly summary: string | null;
  readonly status: 'pending' | 'running' | 'done' | 'failed' | 'blocked' | 'skipped';
  readonly raw_status: string;
  readonly acceptance_criterion: string | null;
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly updated_at: string;
  readonly worker_id: string | null;
  readonly evidence: readonly ProjectedEvidence[];
}

export interface ProjectedChildRun {
  readonly run_id: string;
  readonly title: string;
  readonly status: string;
  readonly worker: RunWorker;
  readonly plan: RunPlanSummary;
  readonly has_plan: boolean;
  readonly steps: readonly ProjectedPlanStep[];
  readonly evidence: readonly ProjectedEvidence[];
}

export interface RunFootprintProjection {
  readonly run_id: string;
  readonly status: string;
  readonly has_plan: boolean;
  readonly plan_version: number;
  readonly acceptance_status: string;
  readonly worker: RunWorker;
  readonly plan: RunPlanSummary;
  readonly steps: readonly ProjectedPlanStep[];
  readonly workers: readonly RunWorker[];
  readonly child_runs: readonly ProjectedChildRun[];
  readonly legacy_steps: readonly ProjectedEvidence[];
}

export interface AgentMessageDeliverableRecord {
  readonly kind: 'file' | 'board' | 'media' | 'library_item';
  readonly title?: string | undefined;
  readonly path?: string | undefined;
  readonly library_item_id?: string | undefined;
  readonly board_id?: string | undefined;
  readonly mime_type?: string | undefined;
}

export interface AgentMessageRecord {
  readonly id: string;
  readonly thread_id: string;
  readonly run_id: string;
  readonly from_role: 'main' | 'subagent';
  readonly from_agent_id: string;
  readonly to_role: 'main' | 'subagent';
  readonly to_agent_id: string;
  readonly kind: 'instruction' | 'progress' | 'question' | 'done' | 'error';
  readonly content: string;
  readonly deliverables?: readonly AgentMessageDeliverableRecord[] | undefined;
  readonly created_at: string;
  readonly delivered_at?: string | null | undefined;
}

export interface RunRecord {
  readonly id: string;
  readonly thread_id: string;
  readonly goal_id?: string | null | undefined;
  readonly title: string;
  readonly mode: 'sop' | 'react';
  readonly worker_adapter?: WorkerAdapterKind | undefined;
  readonly dispatch_mode?: string | undefined;
  readonly summary_md?: string | null | undefined;
  readonly active_step_name?: string | null | undefined;
  readonly step_count?: number | undefined;
  readonly child_run_count?: number | undefined;
  readonly parent_run_id?: string | null | undefined;
  readonly worker_id?: string | null | undefined;
  readonly worker_label?: string | null | undefined;
  readonly worker_role?: string | null | undefined;
  /** Historical read-only role column (`'worker'` or retired `'verifier'`/`'coordinator'`). */
  readonly agent_role?: string | null | undefined;
  /** ADR-0123: Built-in specialist template (`research`/`worker`/`browser`/`email`) or custom slug. */
  readonly template?: string | null | undefined;
  /** ADR-0123 Lane 2/3: Dedicated execution lane (`'interactive'` vs reserved `'cron'`). */
  readonly lane?: 'interactive' | 'cron' | undefined;
  readonly context_mode?: 'fresh' | 'fork' | null | undefined;
  readonly workspace_cwd?: string | null | undefined;
  readonly isolation?: 'shared' | 'git_worktree' | null | undefined;
  readonly subagent_name?: string | null | undefined;
  readonly error_summary?: string | null | undefined;
  readonly plan_version?: number | undefined;
  readonly acceptance_status?: string | undefined;
  readonly brief_version?: number | undefined;
  readonly brief_pending_ack?: boolean | undefined;
  readonly has_plan?: boolean | undefined;
  readonly plan?: RunPlanSummary | null | undefined;
  readonly worker?: RunWorker | null | undefined;
  readonly workers?: readonly RunWorker[] | undefined;
  readonly status:
    | 'queued'
    | 'running'
    | 'awaiting_approval'
    | 'awaiting_user'
    | 'interrupted'
    | 'paused'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'escalated';
  readonly recovery_state?: Record<string, unknown> | undefined;
  readonly paused_reason?: string | null | undefined;
  readonly max_cost_usd?: number | null | undefined;
  readonly spent_cost_usd?: number | undefined;
  readonly current_round: number;
  readonly max_rounds: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
  readonly live_activity?: RunLiveActivity | null | undefined;
}

export interface RunStepRecord {
  readonly id: string;
  readonly run_id: string;
  readonly step_index: number;
  readonly name: string;
  readonly capability: string;
  readonly status: 'pending' | 'running' | 'succeeded' | 'failed' | 'interrupted';
  readonly error_code: string | null;
  readonly detail_md?: string | null | undefined;
  readonly meta_json?: string | null | undefined;
  readonly plan_step_id?: string | null | undefined;
  readonly worker_id?: string | null | undefined;
  readonly tool_name?: string | null | undefined;
  readonly approval_state?: string | null | undefined;
  readonly output_ref?: string | null | undefined;
  readonly started_at: string;
  readonly finished_at: string | null;
}

export interface RunChildGroup {
  readonly label: string;
  readonly run: RunRecord;
  readonly steps: readonly RunStepRecord[];
}

export interface RunDeliverableLink {
  readonly id: string;
  readonly title: string;
  readonly artifact_kind: string;
  readonly mime_type: string;
  readonly bytes?: number | undefined;
  readonly board_id?: string | null | undefined;
}

export interface WatchFindingRecord {
  readonly id: string;
  readonly run_id: string;
  readonly concern: 'liveness' | 'progress' | 'acceptance' | 'cost';
  readonly severity: 'info' | 'warn' | 'critical';
  readonly summary: string;
  readonly status: 'open' | 'acknowledged' | 'resolved' | 'dismissed';
  readonly created_at: string;
  readonly resolved_at?: string | null | undefined;
}

export interface BriefRevisionRecord {
  readonly id: string;
  readonly version: number;
  readonly cause: 'initial' | 'steer' | 'override';
  readonly created_by: string;
  readonly created_at: string;
  readonly acked_at: string | null;
  readonly ack_note: string | null;
  readonly verification_route: string;
  readonly route_rule_id: string | null;
  readonly route_mapping_version: string | null;
  readonly acceptance_criteria: readonly string[];
  readonly brief: Record<string, unknown> | null;
}

export interface RunBriefStatus {
  readonly version: number;
  readonly acked_version: number;
  readonly pending_ack: boolean;
  readonly latest_acked_at: string | null;
  readonly revision_count: number;
  readonly revisions: readonly BriefRevisionRecord[];
}

export interface RunDetailPayload {
  readonly run: RunRecord;
  readonly brief?: RunBriefStatus | null | undefined;
  readonly brief_revisions?: readonly BriefRevisionRecord[] | undefined;
  readonly steps: readonly RunStepRecord[];
  readonly child_runs?: readonly RunChildGroup[] | undefined;
  readonly deliverables?: readonly RunDeliverableLink[] | undefined;
  readonly footprint?: RunFootprintProjection | null | undefined;
  readonly plan_projection?: RunFootprintProjection | null | undefined;
  readonly live_activity?: RunLiveActivity | null | undefined;
  readonly latest_checkpoint?: {
    readonly state_json: string;
    readonly next_step: string | null;
  } | null;
  readonly checkpoints?: readonly HumanCheckpointRecord[] | undefined;
  readonly pending_checkpoint?: HumanCheckpointRecord | null | undefined;
  readonly approvals?: readonly RunApprovalSummary[] | undefined;
  readonly permission_summary?: RunPermissionSummary | undefined;
  readonly agent_messages?: readonly AgentMessageRecord[] | undefined;
  readonly watch_findings?: readonly WatchFindingRecord[] | undefined;
  readonly watch_signals?:
    | readonly {
        readonly id: string;
        readonly signal_type: string;
        readonly status: string;
        readonly created_at: string;
      }[]
    | undefined;
}

export interface GoalActivityEntry {
  readonly id: string;
  readonly run_id?: string | null | undefined;
  readonly kind: string;
  readonly title?: string | undefined;
  readonly summary: string;
  readonly status: string;
  readonly routine_id?: string | null | undefined;
  readonly routine_title?: string | null | undefined;
  readonly routine_last_status?: string | null | undefined;
  readonly trigger_source?: 'manual' | 'scheduled' | null | undefined;
  readonly output_kind?: string | null | undefined;
  readonly created_at: string;
  readonly updated_at?: string | undefined;
}

export interface GoalDetailPayload {
  readonly goal: GoalRecord;
  readonly subgoals: readonly GoalRecord[];
  readonly routines: readonly RoutineRecord[];
  readonly activity: readonly GoalActivityEntry[];
  readonly events?: readonly GoalActivityEntry[] | undefined;
  readonly derived_status?: GoalDerivedStatus | undefined;
  readonly next_run_at?: string | null | undefined;
  readonly routine_count?: number | undefined;
  readonly active_routine_count?: number | undefined;
  readonly last_activity_at?: string | null | undefined;
  readonly current_state?: GoalCurrentState | undefined;
  readonly evaluated_at?: string | undefined;
}

export interface GoalWorkspaceFileEntry {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly managed?: boolean | undefined;
}

export interface ManagedGoalWorkspaceReadme {
  readonly goal_id: string;
  readonly path: string;
  readonly rev: number;
  readonly content_md: string;
  readonly content_sha256: string;
  readonly bytes: number;
  readonly generated_at: string;
  readonly updated_at: string;
}

export interface GoalWorkspaceRevision {
  readonly goal_id: string;
  readonly rev: number;
  readonly parent_rev: number | null;
  readonly manifest_json: string;
  readonly message_md: string | null;
  readonly created_by_run_id: string | null;
  readonly created_at: string;
  readonly files: readonly GoalWorkspaceFileEntry[];
}

export interface GoalWorkspaceConflictSummary {
  readonly base_rev: number;
  readonly head_rev: number;
  readonly attempted_paths: readonly string[];
  readonly diff_entries: number;
  readonly created_at: string;
}

export interface GoalWorkspaceSnapshot {
  readonly goal_id: string;
  readonly head_rev: number;
  readonly workspace_thread_id: string | null;
  readonly updated_at: string | null;
  readonly files: readonly GoalWorkspaceFileEntry[];
  readonly revisions: readonly GoalWorkspaceRevision[];
  readonly latest_conflict?: GoalWorkspaceConflictSummary | null | undefined;
  readonly managed_readme?: ManagedGoalWorkspaceReadme | null | undefined;
}

export interface GoalWorkspaceDiffEntry {
  readonly path: string;
  readonly change: 'added' | 'removed' | 'modified';
  readonly base_sha256: string | null;
  readonly head_sha256: string | null;
  readonly base_bytes: number | null;
  readonly head_bytes: number | null;
  readonly summary: string;
}

export interface GoalWorkspaceDiff {
  readonly goal_id: string;
  readonly from_rev: number;
  readonly to_rev: number;
  readonly added: number;
  readonly removed: number;
  readonly modified: number;
  readonly non_empty: boolean;
  readonly entries: readonly GoalWorkspaceDiffEntry[];
}

export type GoalWorkspaceFileContent =
  | {
      readonly kind: 'text';
      readonly mime_type: string;
      readonly text: string;
      readonly truncated: boolean;
    }
  | { readonly kind: 'binary'; readonly mime_type: string };

export interface TriggerBoardActionResult {
  readonly ok: boolean;
  readonly action_id: string;
  readonly routine_id: string;
  readonly run: RunRecord;
}

export interface RequestEntry {
  readonly id: string;
  readonly source_kind: 'approval' | 'card' | 'proposal' | 'checkpoint';
  readonly card_kind?: string | undefined;
  readonly action_summary?: string | undefined;
  readonly risk_reason?: string | undefined;
  readonly body_source?: string | undefined;
  readonly tainted?: boolean | undefined;
  readonly content_source?: string | undefined;
  readonly taint_warning?: string | undefined;
  readonly run_id?: string | null | undefined;
  readonly connector?: string | undefined;
  readonly destination?: string | undefined;
  readonly use_case?: string | undefined;
  readonly scope?: string | undefined;
  readonly dismissed_at?: string | null | undefined;
  readonly checkpoint_id?: string | null | undefined;
  readonly checkpoint_kind?: string | undefined;
  readonly reissued_from_approval_id?: string | null | undefined;
  readonly evidence?: readonly CheckpointEvidenceRef[] | undefined;
  readonly spend?: CheckpointSpend | null | undefined;
  readonly merged_payment?: boolean | undefined;
  readonly proposal_kind?: string | undefined;
  readonly doc_key?: string | undefined;
  readonly title: string;
  readonly subtitle: string;
  readonly status:
    | 'pending'
    | 'approved'
    | 'changes_requested'
    | 'cancelled'
    | 'denied'
    | 'expired'
    | 'answered'
    | 'dismissed'
    | 'rejected'
    | 'stale';
  readonly thread_id: string;
  readonly message_id: string;
  readonly approval_id?: string | undefined;
  readonly risk_tier?: 'low' | 'medium' | 'high' | undefined;
  readonly is_jumpable?: boolean | undefined;
  readonly expires_at: string | null;
  readonly created_at: string;
  readonly decided_at?: string | null | undefined;
}

export interface PluginCardDetail {
  readonly card_kind: 'plugin_setup' | 'plugin_component_approval' | string;
  readonly operation: string;
  readonly approval_action?: string | undefined;
  readonly plugin_name: string;
  readonly display_name: string;
  readonly source_type?: string | undefined;
  readonly source_ref?: string | undefined;
  readonly archive_sha256?: string | undefined;
  readonly enabled?: boolean | null | undefined;
  readonly component_type?: string | undefined;
  readonly component_key?: string | undefined;
  readonly component_display_name?: string | undefined;
  readonly digest?: string | undefined;
  readonly scopes?: {
    readonly allowed_tools: readonly string[];
    readonly egress_domains: readonly string[];
  } | null;
  readonly component?: Readonly<Record<string, unknown>> | null;
  readonly components?: readonly Readonly<Record<string, unknown>>[];
  readonly warnings?: readonly string[];
  readonly hook_isolation_notices?: readonly PluginHookIsolationNotice[] | undefined;
  readonly suggested_permissions?: PluginSuggestedPermissions | null | undefined;
}

export interface RequestDetailPayload {
  readonly id: string;
  readonly card_id?: string | undefined;
  readonly source_kind: 'approval' | 'card' | 'proposal' | 'checkpoint';
  readonly action_summary?: string | undefined;
  readonly risk_reason?: string | undefined;
  readonly body_source?: string | undefined;
  readonly tainted?: boolean | undefined;
  readonly content_source?: string | undefined;
  readonly taint_warning?: string | undefined;
  readonly dismissed_at?: string | null | undefined;
  readonly proposal_kind?: string | undefined;
  readonly doc_key?: string | undefined;
  readonly card_kind?: string | undefined;
  readonly title: string;
  readonly subtitle: string;
  readonly status: RequestEntry['status'];
  readonly thread_id: string;
  readonly message_id: string;
  readonly expires_at: string | null;
  readonly created_at: string;
  readonly decided_at: string | null;
  readonly questions: readonly InteractionQuestion[];
  readonly answers: unknown;
  readonly selected_value?: unknown;
  readonly selected_label?: unknown;
  readonly approval: {
    readonly id: string;
    readonly connector: string;
    readonly destination: string;
    readonly destination_label_zh?: string | undefined;
    readonly destination_label_en?: string | undefined;
    readonly use_case: string;
    readonly impact_summary: string;
    readonly action_summary?: string | undefined;
    readonly risk_reason?: string | undefined;
    readonly body_source?: string | undefined;
    readonly tainted?: boolean | undefined;
    readonly content_source?: string | undefined;
    readonly taint_warning?: string | undefined;
    readonly script_preview: string | null;
    readonly scope: string;
    readonly risk_tier: string;
    readonly status: string;
    readonly expires_at: string | null;
    readonly decided_at: string | null;
    readonly consumed_at: string | null;
    readonly granted_by_device_id: string | null;
    readonly dismissed_at?: string | null | undefined;
    readonly dismissed_by_device_id?: string | null | undefined;
    readonly checkpoint_id?: string | null | undefined;
    readonly spend_fingerprint?: string | null | undefined;
    readonly reissued_from_approval_id?: string | null | undefined;
  } | null;
  readonly checkpoint?: HumanCheckpointRecord | null | undefined;
  readonly evidence?: readonly CheckpointEvidenceRef[] | undefined;
  readonly elicitation?: ElicitationPayload | null | undefined;
  readonly plugin_card?: PluginCardDetail | null | undefined;
  readonly proposal: {
    readonly id: string;
    readonly doc_key: string;
    readonly base_sha256: string;
    readonly proposed_content_md: string;
    readonly diff_md: string;
    readonly reason_md: string;
    readonly status: string;
    readonly decided_at: string | null;
  } | null;
  readonly run: {
    readonly id: string;
    readonly title: string;
    readonly status: string;
    readonly worker_label?: string | null | undefined;
    readonly summary_md?: string | null | undefined;
  } | null;
  readonly thread: {
    readonly id: string;
    readonly title?: string | undefined;
    readonly kind?: string | undefined;
  } | null;
}

export interface BoardConfig {
  readonly html?: string | undefined;
  readonly summary?: string | undefined;
  readonly app_mode?: 'static' | 'interactive' | undefined;
  readonly state?: Record<string, unknown> | undefined;
  readonly actions?: readonly AppDeclaredAction[] | undefined;
  readonly presentation_surface?: 'micro_card' | 'app_bundle' | undefined;
  readonly bundle_id?: string | undefined;
  readonly entry_path?: string | undefined;
  readonly app_icon?: AppIconSpec | undefined;
}

export interface FsEntryRecord {
  readonly name: string;
  readonly path: string;
  readonly kind: 'dir' | 'file';
  readonly size: number;
  readonly modified_at: string;
  readonly mime_type: string;
}

export interface FsFilePreview {
  readonly path: string;
  readonly name: string;
  readonly kind: 'text' | 'media' | 'binary';
  readonly mime_type: string;
  readonly size: number;
  readonly content?: string | undefined;
  readonly truncated?: boolean | undefined;
  readonly raw_url?: string | undefined;
}

export interface BoardRecord {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly icon: string;
  readonly kind: 'html_app';
  readonly pinned_to_rail: number;
  readonly sort_order: number;
  readonly entry_library_item_id?: string | null | undefined;
  readonly workspace_thread_id?: string | null | undefined;
  readonly config_json: string;
  readonly archived_to_home_at: string | null;
  readonly updated_at: string;
}

export type PresentationSurface = 'micro_card' | 'app_bundle';

export interface BundlePreviewTargetRecord {
  readonly entry_url: string;
  readonly sandbox: 'allow-scripts allow-same-origin' | 'allow-scripts';
  readonly probe_url?: string | undefined;
}

export interface BundlePreviewDescriptorRecord {
  readonly library_item_id: string;
  readonly presentation_surface: PresentationSurface;
  readonly bundle_id?: string | undefined;
  readonly entry_path: string;
  readonly mode: 'per_bundle' | 'opaque_fallback' | 'auto';
  readonly primary?: BundlePreviewTargetRecord | undefined;
  readonly fallback?: BundlePreviewTargetRecord | undefined;
}

export interface LibraryItemRecord {
  readonly id: string;
  readonly source_run_id: string | null;
  readonly title: string;
  readonly artifact_kind:
    'markdown' | 'table' | 'code_diff' | 'mermaid' | 'html_preview' | 'media' | 'file';
  readonly mime_type: string;
  readonly bytes: number;
  readonly content_hash?: string | undefined;
  readonly tags_json?: string | undefined;
  readonly presentation_surface?: PresentationSurface | undefined;
  readonly bundle_manifest_json?: string | undefined;
  readonly created_at: string;
}

export interface LibraryItemRevisionSummary {
  readonly kind: 'created' | 'updated' | 'restored';
  readonly title_before: string | null;
  readonly title_after: string;
  readonly title_changed: boolean;
  readonly chars_before: number;
  readonly chars_after: number;
  readonly chars_delta: number;
  readonly lines_before: number;
  readonly lines_after: number;
  readonly lines_delta: number;
  readonly added_lines: number;
  readonly removed_lines: number;
  readonly added_chars: number;
  readonly removed_chars: number;
  readonly excerpt_before: string;
  readonly excerpt_after: string;
  readonly restored_from_rev?: number | undefined;
}

export interface LibraryItemRevisionRecord {
  readonly item_id: string;
  readonly rev: number;
  readonly title: string;
  readonly content_hash: string;
  readonly bytes: number;
  readonly chars: number;
  readonly lines: number;
  readonly created_at: string;
  readonly summary: LibraryItemRevisionSummary;
  readonly human_summary: string;
}

export interface LibraryItemRevisionDetailRecord extends LibraryItemRevisionRecord {
  readonly content_text: string;
}

export interface LibraryItemRevisionListPayload {
  readonly item_id: string;
  readonly revisions: readonly LibraryItemRevisionRecord[];
  readonly items?: readonly LibraryItemRevisionRecord[] | undefined;
  readonly count: number;
  readonly latest_rev: number;
}

export interface LibraryItemRevisionRestoreResult {
  readonly ok: boolean;
  readonly changed: boolean;
  readonly unchanged?: boolean | undefined;
  readonly item: LibraryItemRecord;
  readonly revision: LibraryItemRevisionRecord | null;
  readonly revision_count: number;
}

export interface TrashLibraryItemRecord extends LibraryItemRecord {
  readonly deleted_at: string;
  readonly days_remaining: number;
}

export interface TrashBoardRecord extends BoardRecord {
  readonly deleted_at: string;
  readonly days_remaining: number;
}

export interface TrashListPayload {
  readonly library_items: readonly TrashLibraryItemRecord[];
  readonly boards: readonly TrashBoardRecord[];
  readonly retention_days: number;
}

export type McpTransportKind = 'stdio' | 'stdio_sandbox' | 'streamable_http' | 'sse';

export interface McpRuntimeStatus {
  readonly state: 'connected' | 'idle' | 'disconnected' | 'error';
  readonly last_error?: string | undefined;
  readonly tool_count?: number | undefined;
  readonly last_used_at?: string | undefined;
  readonly connected_at?: string | undefined;
}

export interface McpToolOverride {
  readonly risk_tier: 'low' | 'medium' | 'high';
  readonly disabled: boolean;
}

export interface McpToolInfo {
  readonly name: string;
  readonly description?: string | undefined;
  readonly risk_tier: string;
  readonly disabled?: boolean | undefined;
  readonly read_only_hint?: boolean | undefined;
  readonly destructive_hint?: boolean | undefined;
}

export interface McpServerRecord {
  readonly id: string;
  readonly name: string;
  readonly transport: McpTransportKind;
  readonly endpoint_or_cmd: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly manifest_sha256: string;
  readonly allowlist: readonly string[];
  readonly auth_mode?: 'none' | 'surrogate_header' | 'oauth2_pkce' | undefined;
  readonly credential_handles?: readonly string[] | undefined;
  readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
  readonly elicitation_policy?: 'deny' | 'approval_gated' | undefined;
  readonly tool_overrides?: Readonly<Record<string, McpToolOverride>> | undefined;
  readonly source_type?: string | undefined;
  readonly plugin_name?: string | undefined;
  readonly component_key?: string | undefined;
  readonly status?: string | undefined;
  readonly approval_state?: string | undefined;
  readonly runtime_status?: McpRuntimeStatus | undefined;
  readonly enabled: boolean;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface McpInspectPayload {
  readonly ok?: boolean | undefined;
  readonly server_id: string;
  readonly name: string;
  readonly transport?: McpTransportKind | undefined;
  readonly latency_ms?: number | undefined;
  readonly runtime_status?: McpRuntimeStatus | undefined;
  readonly tools: readonly McpToolInfo[];
}

export type PluginSourceType =
  | 'builtin'
  | 'url'
  | 'upload'
  | 'directory'
  | 'git'
  | 'conversation'
  | 'direct_mcp'
  | 'legacy-mcp'
  | 'legacy-skill'
  | 'legacy';

export type PluginPackageFormat = 'agent_plugin_v1' | 'agentskills_dir_v1' | 'claude_plugin_v1';

export type PluginStatus =
  | 'ready'
  | 'needs_approval'
  | 'disabled'
  | 'invalid'
  | 'unsupported'
  | 'quarantined'
  | 'unavailable'
  | 'error';

export type PluginComponentType = 'skill' | 'mcp' | 'agent' | 'hook' | 'unsupported';

export type PluginHookIsolationStatus =
  'host_command_disabled' | 'declarative_allowed' | 'unsupported_disabled';

export interface PluginHookIsolationNotice {
  readonly hook_key: string;
  readonly display_name: string;
  readonly status: PluginHookIsolationStatus;
  readonly host_command_disabled: boolean;
  readonly isolation_notice: string;
}

export interface PluginSuggestedPermissions {
  readonly sandbox_shell: boolean;
  readonly egress_domains: readonly string[];
  readonly reasons: readonly string[];
}

export interface PluginCardDecideOptions {
  readonly approve_sandbox_shell?: boolean | undefined;
  readonly approved_egress_domains?: readonly string[] | undefined;
}

export type PluginComponentStatus =
  | 'ready'
  | 'needs_approval'
  | 'disabled'
  | 'invalid'
  | 'unsupported'
  | 'quarantined'
  | 'unavailable';

export type PluginApprovalState = 'not_required' | 'pending' | 'approved' | 'revoked';

export interface PluginComponentRecord {
  readonly plugin_name: string;
  readonly component_type: PluginComponentType;
  readonly component_key: string;
  readonly source_path: string;
  readonly display_name: string;
  readonly digest: string;
  readonly enabled: boolean;
  readonly status: PluginComponentStatus;
  readonly config: Readonly<Record<string, unknown>>;
  readonly allowed_tools: readonly string[];
  readonly egress_domains: readonly string[];
  readonly hook_isolation_status?: PluginHookIsolationStatus | undefined;
  readonly host_command_disabled?: boolean | undefined;
  readonly isolation_notice?: string | undefined;
  readonly vetting_status?: string | null | undefined;
  readonly quarantine_reason?: string | null | undefined;
  readonly approval_state: PluginApprovalState;
  readonly approved_digest?: string | null | undefined;
  readonly approval_id?: string | null | undefined;
  readonly approved_at?: string | null | undefined;
  readonly previous_approved_digest?: string | null | undefined;
  readonly previous_approved_at?: string | null | undefined;
  readonly trial_status?: 'pending' | 'passed' | 'failed' | 'unavailable' | null | undefined;
  readonly trial_result?: Readonly<Record<string, unknown>> | undefined;
  readonly consecutive_failures?: number | undefined;
  readonly rollback_available?: boolean | undefined;
  readonly error?: Readonly<Record<string, unknown>> | null | undefined;
  readonly usage_count: number;
  readonly success_count: number;
  readonly failure_count: number;
  readonly score: number;
  readonly last_used_at?: string | null | undefined;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PluginRecord {
  readonly name: string;
  readonly display_name: string;
  readonly description: string;
  readonly version: string;
  readonly source_type: PluginSourceType;
  readonly source_ref?: string | null | undefined;
  readonly archive_sha256?: string | null | undefined;
  readonly manifest_sha256: string;
  readonly package_format?: PluginPackageFormat | undefined;
  readonly enabled: boolean;
  readonly status: PluginStatus;
  readonly error?: Readonly<Record<string, unknown>> | null | undefined;
  readonly installed_at: string;
  readonly updated_at: string;
  readonly built_in?: boolean | undefined;
  readonly components?: readonly PluginComponentRecord[] | undefined;
  readonly hook_isolation_notices?: readonly PluginHookIsolationNotice[] | undefined;
  readonly suggested_permissions?: PluginSuggestedPermissions | undefined;
}

export interface PluginStagePreview {
  readonly ticket_id: string;
  readonly plugin_name: string;
  readonly display_name: string;
  readonly version: string;
  readonly description: string;
  readonly source_type: PluginSourceType;
  readonly source_ref?: string | null | undefined;
  readonly archive_sha256: string;
  readonly manifest_sha256: string;
  readonly package_format?: PluginPackageFormat | undefined;
  readonly warnings: readonly string[];
  readonly hook_isolation_notices?: readonly PluginHookIsolationNotice[] | undefined;
  readonly suggested_permissions?: PluginSuggestedPermissions | undefined;
  readonly components: readonly Readonly<Record<string, unknown>>[];
  readonly requires_confirmation: true;
}

export interface PluginAuditResult {
  readonly ok: boolean;
  readonly plugins: number;
  readonly components: number;
  readonly quarantined: readonly string[];
  readonly invalid: readonly string[];
  readonly unavailable: readonly string[];
}

export interface ElicitationField {
  readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly enum?: readonly string[] | undefined;
  readonly enumNames?: readonly string[] | undefined;
  readonly default?: string | number | boolean | readonly string[] | undefined;
  readonly minLength?: number | undefined;
  readonly maxLength?: number | undefined;
  readonly format?: 'date' | 'uri' | 'email' | 'date-time' | undefined;
  readonly minimum?: number | undefined;
  readonly maximum?: number | undefined;
  readonly minItems?: number | undefined;
  readonly maxItems?: number | undefined;
  readonly items?:
    | {
        readonly type: 'string';
        readonly enum?: readonly string[] | undefined;
        readonly oneOf?: readonly { readonly const: string; readonly title: string }[] | undefined;
      }
    | undefined;
}

export interface ElicitationSchema {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, ElicitationField>>;
  readonly required: readonly string[];
}

export interface ElicitationPayload {
  readonly server_id: string;
  readonly server_name?: string | undefined;
  readonly plugin_name?: string | undefined;
  readonly component_key?: string | undefined;
  readonly tool_name: string;
  readonly mode: 'form' | 'url';
  readonly url?: string | null | undefined;
  readonly message: string;
  readonly requested_schema: ElicitationSchema;
  readonly approval_id?: string | undefined;
  readonly expires_at?: string | null | undefined;
  readonly consumed?: boolean | undefined;
}

export type OfficePreviewPayload =
  | {
      readonly kind: 'table';
      readonly sheets: readonly {
        readonly name: string;
        readonly headers: readonly string[];
        readonly rows: readonly (readonly string[])[];
        readonly totalRows: number;
      }[];
    }
  | {
      readonly kind: 'slides';
      readonly slides: readonly {
        readonly index: number;
        readonly title: string;
        readonly bullets: readonly string[];
      }[];
    }
  | {
      readonly kind: 'document';
      readonly paragraphs: readonly string[];
    }
  | {
      readonly kind: 'text';
      readonly text: string;
      readonly truncated: boolean;
    }
  | {
      readonly kind: 'binary';
      readonly mime_type: string;
    };

export interface IdentityDocRecord {
  readonly doc_key: 'IDENTITY.md' | 'SOUL.md' | 'USER.md' | 'MEMORY.md';
  readonly content_md: string;
  readonly version: number;
  readonly last_edited_by: 'user' | 'steward';
  readonly updated_at: string;
}

export interface DeviceRecord {
  readonly id: string;
  readonly name: string;
  readonly platform: 'web' | 'pwa' | 'ios' | 'android' | 'desktop' | 'cli';
  readonly last_seen_at: string;
  readonly revoked_at: string | null;
  readonly created_at: string;
}

export interface RunnerProfileCardRecord {
  readonly id: string;
  readonly display_name: string;
  readonly runtime_kind: 'builtin' | 'acp' | 'a2a';
  readonly capabilities: readonly string[];
  readonly tool_families: readonly string[];
  readonly workspace_requirements: readonly string[];
  readonly online: boolean;
  readonly local_only: boolean;
  readonly allowed_workspaces: readonly string[];
  readonly default_workspace?: string | undefined;
  readonly version?: string | undefined;
  readonly health?: 'online' | 'offline' | 'degraded' | undefined;
  readonly runner_device_id?: string | undefined;
  readonly runner_device_name?: string | undefined;
}

export type HostAgentLoginMode =
  'device_code' | 'oauth_code_paste' | 'oauth_callback_replay' | 'api_key';

export type HostAgentAuthStatus = 'signed_in' | 'signed_out' | 'unknown';

export type HostAgentCredentialEnvVar =
  'ANTHROPIC_API_KEY' | 'CLAUDE_CODE_OAUTH_TOKEN' | 'OPENAI_API_KEY' | 'GEMINI_API_KEY';

export interface DetectedExternalAgentRecord {
  readonly id: string;
  readonly display_name: string;
  readonly status: 'ready' | 'needs_bridge' | 'not_installed';
  readonly acp_command: string | null;
  readonly acp_args: readonly string[];
  readonly base_command: string;
  readonly base_installed: boolean;
  readonly version: string | null;
  readonly install_command: string;
  readonly bridge_install_command: string | null;
  readonly login_command: string;
  readonly auto_installable?: boolean | undefined;
  readonly managed_install?: boolean | undefined;
  readonly login_modes?: readonly HostAgentLoginMode[] | undefined;
  readonly auth_status?: HostAgentAuthStatus | undefined;
  readonly credential_env_options?:
    readonly { readonly env_var: HostAgentCredentialEnvVar; readonly label: string }[] | undefined;
  readonly capabilities: readonly string[];
  readonly tool_families: readonly string[];
}

export interface HostExternalAgentsPayload {
  readonly detected_at: string;
  readonly items: readonly DetectedExternalAgentRecord[];
}

export interface HostAgentInstallJobRecord {
  readonly job_id: string;
  readonly agent_id: string;
  readonly status: 'running' | 'completed' | 'failed';
  readonly packages: readonly string[];
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly error_code: string | null;
  readonly error_message: string | null;
  readonly log_tail: string;
}

export interface HostAgentLoginSessionRecord {
  readonly session_id: string;
  readonly agent_id: string;
  readonly mode: HostAgentLoginMode;
  readonly status:
    | 'starting'
    | 'awaiting_browser'
    | 'awaiting_code'
    | 'awaiting_callback'
    | 'completed'
    | 'failed'
    | 'cancelled';
  readonly auth_url: string | null;
  readonly user_code: string | null;
  readonly message: string | null;
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly expires_at: string;
}

export interface LocalHostRunnerStatusRecord {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly online: boolean;
  readonly device_id: string | null;
  readonly display_name: string | null;
  readonly workspaces: readonly string[];
  readonly default_workspace: string;
  readonly profile_ids: readonly string[];
  readonly last_error: string | null;
  readonly started_at: string | null;
}

export interface RunnerDeviceRecord {
  readonly id: string;
  readonly display_name: string;
  readonly profiles: readonly RunnerProfileCardRecord[];
  readonly allowed_workspaces: readonly string[];
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly paired_at: string;
  readonly last_seen_at: string | null;
  readonly revoked_at: string | null;
  readonly created_at: string;
  readonly online: boolean;
}

export interface RunnerDevicesPayload {
  readonly runner_enabled: boolean;
  readonly protocol_version: string;
  readonly public_origin?: string | null | undefined;
  readonly allow_insecure_loopback?: boolean | undefined;
  readonly local_host?: LocalHostRunnerStatusRecord | null | undefined;
  readonly items: readonly RunnerDeviceRecord[];
  readonly external_profiles?: readonly RunnerProfileCardRecord[] | undefined;
}

export interface RunnerPairingCodePayload {
  readonly pairing_code: string;
  readonly expires_at: string;
  readonly created_at: string;
}

export interface UserStateRecord {
  readonly timezone: string;
  readonly locale: LocaleCode;
  readonly memory_paused: number;
}

export interface CapsuleItemRecord {
  readonly id: string;
  readonly kind: 'approval' | 'digest' | 'run_alert';
  readonly ref_id: string;
  readonly title: string;
  readonly surface_target: string;
  readonly expires_at: string | null;
  readonly dedupe_key?: string | null | undefined;
}

export interface AttentionCapsulePayload {
  readonly user_state: UserStateRecord;
  readonly capsule_items: readonly CapsuleItemRecord[];
  readonly digest_items?: readonly CapsuleItemRecord[] | undefined;
  readonly pending_approvals: readonly ApprovalItem[];
}

export interface SearchResultPayload {
  readonly claims: ReadonlyArray<{
    readonly claim: {
      readonly id: string;
      readonly topic: string;
      readonly text: string;
      readonly source_quote: string;
    };
  }>;
  readonly messages: ReadonlyArray<{
    readonly id: string;
    readonly thread_id: string;
    readonly role: string;
    readonly content_json: string;
    readonly created_at: string;
    readonly snippet?: string | undefined;
    readonly thread_title?: string | undefined;
  }>;
  readonly library_items?: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly artifact_kind: string;
    readonly mime_type: string;
    readonly bytes: number;
    readonly tags_json?: string | null | undefined;
    readonly created_at: string;
    readonly snippet?: string | undefined;
    readonly source?: 'collection' | undefined;
    readonly match_kind?: 'title' | 'tags' | 'content' | undefined;
    readonly open?: { readonly kind: 'collection_item'; readonly item_id: string } | undefined;
  }>;
  readonly workspace_documents?: ReadonlyArray<{
    readonly goal_id: string;
    readonly goal_title: string;
    readonly path: string;
    readonly name: string;
    readonly rev: number;
    readonly source?: 'workspace' | undefined;
    readonly match_kind?: 'content' | 'path' | undefined;
    readonly snippet?: string | undefined;
    readonly open?:
      | {
          readonly kind: 'workspace_file';
          readonly goal_id: string;
          readonly path: string;
          readonly rev: number;
        }
      | undefined;
  }>;
  readonly boards?: ReadonlyArray<{
    readonly id: string;
    readonly slug: string;
    readonly title: string;
    readonly kind: string;
    readonly summary?: string | undefined;
    readonly updated_at: string;
    readonly snippet?: string | undefined;
  }>;
  readonly goals?: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly parent_id: string | null;
    readonly title: string;
    readonly subtitle: string | null;
    readonly status: string;
    readonly updated_at: string;
    readonly snippet?: string | undefined;
  }>;
  readonly workspace_files?: ReadonlyArray<{
    readonly path: string;
    readonly name: string;
    readonly size: number;
    readonly modified_at: string;
    readonly mime_type: string;
    readonly source?: 'device' | undefined;
    readonly match_kind?: 'name' | 'content' | undefined;
    readonly snippet?: string | undefined;
  }>;
}

export interface PairingInvitePayload {
  readonly invite_id: string;
  readonly one_time_secret: string;
  readonly server_x25519_pub: string;
  readonly expires_at: string;
  readonly public_origin?: string | undefined;
  readonly pair_url?: string | undefined;
  readonly desktop_pair_url?: string | undefined;
}

export interface CompanionVideoSetting {
  readonly enabled: boolean;
}

export type PresetAvatarId = 'companion' | 'orb' | 'cat' | 'bot' | 'fox' | 'moon';

export interface AvatarStateMedia {
  readonly poster_image: string;
  readonly loop_video?: string | undefined;
  readonly animated_webp?: string | undefined;
}

export interface CharacterAvatarConfig {
  readonly kind: 'preset' | 'custom_file';
  readonly preset_id?: PresetAvatarId | undefined;
  readonly file_path?: string | undefined;
  readonly video_companion_enabled: boolean;
  readonly states?: Readonly<Partial<Record<PresenceState, AvatarStateMedia>>> | undefined;
}

export interface CharacterViewState {
  readonly character: {
    readonly display_name: string;
    readonly avatar: CharacterAvatarConfig;
  };
  readonly style_note: string;
}

export type ProviderKind = 'openai' | 'anthropic' | 'google' | 'openai_compatible';
export type ApiProtocol =
  'openai_responses' | 'openai_chat' | 'anthropic_messages' | 'google_genai';
export type ModelKind = 'chat' | 'embedding' | 'image' | 'video';
export type ModelScenario = 'dialogue' | 'creation' | 'steward' | 'watch' | 'quick';
export type ReasoningEffort =
  | 'default'
  | 'off'
  | 'disabled'
  | 'enabled'
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';
export type FontScale = 'small' | 'compact' | 'comfortable' | 'large' | 'xlarge';

export interface ModelCapabilities {
  readonly vision?: boolean | undefined;
  readonly pdf?: boolean | undefined;
  readonly audio?: boolean | undefined;
  readonly video?: boolean | undefined;
  readonly tools?: boolean | undefined;
  readonly reasoning?: boolean | undefined;
  readonly imageGen?: boolean | undefined;
  readonly videoGen?: boolean | undefined;
  readonly promptCaching?: boolean | undefined;
  readonly structuredOutput?: boolean | undefined;
  readonly nativeWebSearch?: boolean | undefined;
  readonly midConversationSystem?: boolean | undefined;
}

export type MotionIntensity = 'full' | 'soft' | 'off';

export interface UiPrefs {
  readonly font_scale: FontScale;
  readonly motion_intensity: MotionIntensity;
  readonly quiet_hours_enabled: boolean;
  readonly quiet_hours_start: string;
  readonly quiet_hours_end: string;
  readonly proactive_reminders_enabled: boolean;
  readonly max_proactive_per_day: number;
  readonly heartbeat_enabled: boolean;
  readonly heartbeat_checks_per_day: number;
  readonly auto_approve_personality_edits: boolean;
  readonly show_receipt_entry: boolean;
}

export interface ModelConfigState {
  readonly vault_unlocked: boolean;
  readonly configured_handles: readonly string[];
  readonly providers_v2: ProvidersConfigV2;
}

export type UsageRange = 'today' | '7d' | '30d' | 'all';

export interface UsageSummaryItem {
  readonly plane: string;
  readonly provider: string;
  readonly model: string;
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number | undefined;
  readonly costUsd: number;
  readonly priced?: boolean | undefined;
  readonly pricingStatus?: 'priced' | 'free' | 'unknown' | undefined;
}

export interface VaultCredentialItem {
  readonly handle: string;
  readonly alias: string;
  readonly kind: 'model' | 'custom';
}

export interface VaultCredentialsPayload {
  readonly vault_unlocked: boolean;
  readonly items: readonly VaultCredentialItem[];
}

export interface ApprovalPolicyState {
  readonly web_fetch: 'auto' | 'ask';
  readonly external_message: 'always_ask';
  readonly payment_and_delete: 'always_once';
}

export interface SettingsRuntimeState {
  readonly sandbox_ready: boolean;
  readonly configured?: boolean;
  readonly broker_status?: 'not_configured' | 'unchecked' | 'ready' | 'degraded' | 'unavailable';
  readonly docker_ready?: boolean | null;
  readonly sandbox_image_present?: boolean | null;
  readonly degraded_reasons?: readonly string[];
  readonly package_profile?: {
    readonly enabled: boolean;
    readonly registry_configured: boolean;
    readonly cache_dir: string | null;
  } | null;
  readonly build_profile?: {
    readonly enabled: boolean;
    readonly mode: 'disabled' | 'allowlist' | 'public';
    readonly cache_dir: string | null;
  } | null;
  readonly last_checked_at?: string | null;
}

export interface UsagePlaneBreakdownItem {
  readonly plane: string;
  readonly calls: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_tokens: number;
  readonly cost_usd: number;
}

export interface UsageLayerBreakdownItem {
  /** `'verifier'` is retained strictly for read-only historical `model_usage` DB rows. */
  readonly layer: 'main' | 'worker' | 'verifier' | 'steward';
  readonly calls: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_tokens: number;
  readonly thinking_tokens: number;
  readonly cost_usd: number;
}

export interface UsageDailyItem {
  readonly date: string;
  readonly calls: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_tokens: number;
  readonly cost_usd: number;
}

export interface UsageBreakdownPayload {
  readonly range: string;
  readonly items: readonly UsageSummaryItem[];
  readonly totals: {
    readonly calls: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_read_tokens: number;
    readonly cache_write_tokens?: number | undefined;
    readonly thinking_tokens?: number | undefined;
    readonly cache_hit_rate: number;
    readonly cost_usd: number;
    readonly priced_tokens?: number | undefined;
    readonly unpriced_tokens?: number | undefined;
    readonly unpriced_calls?: number | undefined;
    readonly pricing_catalog_updated_at?: string | undefined;
  };
  readonly by_plane: readonly UsagePlaneBreakdownItem[];
  readonly by_layer?: readonly UsageLayerBreakdownItem[] | undefined;
  readonly daily?: readonly UsageDailyItem[] | undefined;
  readonly by_model: readonly UsageSummaryItem[];
}

export interface ModelEntryV2 {
  readonly id: string;
  readonly modelId: string;
  readonly label?: string | undefined;
  readonly kind: ModelKind;
  readonly smartConfig?: boolean | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly capabilities?: ModelCapabilities | undefined;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly reasoningLevels?: readonly ReasoningEffort[] | undefined;
  readonly reasoningParamMap?: string | undefined;
  readonly inputCostPer1M: number;
  readonly outputCostPer1M: number;
  readonly cacheReadCostPer1M?: number | undefined;
  readonly cacheWriteCostPer1M?: number | undefined;
  readonly enabled: boolean;
}

export interface ProviderEntryV2 {
  readonly id: string;
  readonly name: string;
  readonly templateId?: string | undefined;
  readonly providerKind: ProviderKind;
  readonly apiProtocol: ApiProtocol;
  readonly baseUrl?: string | undefined;
  readonly credentialHandle: string;
  readonly allowPrivateHost?: boolean | undefined;
  readonly enabled: boolean;
  readonly models: readonly ModelEntryV2[];
}

export interface LayerAssignmentsV2 {
  readonly primaryModelRef: string | null;
  readonly lightweightModelRef?: string | null | undefined;
  readonly dialogue?: string | null | undefined;
  readonly worker?: string | null | undefined;
  readonly router?: string | null | undefined;
  readonly watch?: string | null | undefined;
  readonly attention?: string | null | undefined;
  readonly quick?: string | null | undefined;
  readonly media?: string | null | undefined;
}

export interface MediaGenerationConfig {
  readonly enabled: boolean;
  readonly profileId?: string | undefined;
  readonly provider: 'openai' | 'openai_compatible';
  readonly modelId: string;
  readonly credentialHandle: string;
  readonly baseUrl?: string | undefined;
  readonly allowPrivateHost?: boolean | undefined;
}

export interface ProvidersConfigV2 {
  readonly version: 2;
  readonly providers: readonly ProviderEntryV2[];
  readonly assignments: LayerAssignmentsV2;
  readonly scenarioReasoning?:
    Readonly<Partial<Record<ModelScenario, ReasoningEffort>>> | undefined;
  readonly subagentTemplateOverrides?: SubagentTemplateOverridesMap | undefined;
  readonly mediaGeneration?: MediaGenerationConfig | null | undefined;
}

export type ProviderGroup = 'official' | 'cloud' | 'relay' | 'local';

export interface CatalogTemplateItem {
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly name?: string | undefined;
  readonly group?: ProviderGroup | undefined;
  readonly provider?: ProviderKind | undefined;
  readonly providerKind?: ProviderKind | undefined;
  readonly defaultProtocol: ApiProtocol;
  readonly supportedProtocols?: readonly ApiProtocol[] | undefined;
  readonly baseUrl?: string | undefined;
  readonly defaultBaseUrl?: string | undefined;
  readonly description?: string | undefined;
  readonly defaultModels?: readonly string[] | undefined;
  readonly suggestedModels?: readonly string[] | undefined;
}

export interface CatalogModelSpec {
  readonly id: string;
  readonly pattern?: string | undefined;
  readonly label?: string | undefined;
  readonly kind: ModelKind;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly capabilities: ModelCapabilities;
  readonly reasoningLevels: readonly ReasoningEffort[];
  readonly defaultReasoningLevel?: ReasoningEffort | undefined;
  readonly reasoningParamMap?: string | undefined;
}

export interface BundledCatalogPayload {
  readonly version: number;
  readonly revision: number;
  readonly templates: readonly CatalogTemplateItem[];
  readonly models: readonly CatalogModelSpec[];
  readonly cascadingRules?: readonly unknown[] | undefined;
}

export interface PersonalVaultItem {
  readonly id: string;
  readonly name: string;
  readonly site_url: string;
  readonly origin?: string | null | undefined;
  readonly username: string;
  readonly masked_username?: string | undefined;
  readonly credential_handle: string;
  readonly notes: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PersonalVaultPayload {
  readonly vault_unlocked: boolean;
  readonly items: readonly PersonalVaultItem[];
}

export type EmailProviderKind = 'smtp' | 'resend' | 'agentmail';

export interface EmailAccountView {
  readonly id: string;
  readonly provider?: EmailProviderKind | undefined;
  readonly address: string;
  readonly display_name: string;
  readonly smtp_host: string;
  readonly smtp_port: number;
  readonly secure: boolean;
  readonly username: string;
  readonly credential_configured: boolean;
  readonly inbound_enabled?: boolean | undefined;
  readonly webhook_secret_configured?: boolean | undefined;
  readonly webhook_url?: string | null | undefined;
  readonly bound_owner_emails?: readonly string[] | undefined;
  readonly owner_auto_route?: boolean | undefined;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface EmailAccountPayload {
  readonly vault_unlocked: boolean;
  readonly public_origin?: string | undefined;
  readonly items: readonly EmailAccountView[];
}

export interface InboundEmailAttachmentView {
  readonly filename: string;
  readonly content_type: string;
  readonly size: number;
}

export interface InboundEmailView {
  readonly id: string;
  readonly account_id: string;
  readonly provider: 'resend' | 'agentmail';
  readonly email_message_id?: string | null | undefined;
  readonly in_reply_to?: string | null | undefined;
  readonly from_address: string;
  readonly to_addresses: readonly string[];
  readonly subject: string;
  readonly snippet: string;
  readonly body_text?: string | undefined;
  readonly forwarded_excerpt?: string | undefined;
  readonly attachments?: readonly InboundEmailAttachmentView[] | undefined;
  readonly auth_spf: string;
  readonly auth_dkim: string;
  readonly auth_dmarc: string;
  readonly sender_trust: 'owner_verified' | 'owner_unverified' | 'external_untrusted';
  readonly disposition: 'routed_branch' | 'routed_main' | 'digest_only' | 'ignored';
  readonly routed_thread_id?: string | null | undefined;
  readonly routed_message_id: string | null;
  readonly received_at: string;
  readonly created_at: string;
}

export interface InboundEmailListPayload {
  readonly items: readonly InboundEmailView[];
}

export interface OutboundEmailView {
  readonly id: string;
  readonly account_id: string | null;
  readonly provider: EmailProviderKind;
  readonly provider_message_id: string | null;
  readonly from_address: string;
  readonly to_addresses: readonly string[];
  readonly cc_addresses: readonly string[];
  readonly bcc_addresses: readonly string[];
  readonly subject: string;
  readonly body_preview: string;
  readonly thread_id: string | null;
  readonly run_id: string | null;
  readonly in_reply_to: string | null;
  readonly sent_at: string;
  readonly created_at: string;
}

export interface MailboxPayload {
  readonly vault_unlocked: boolean;
  readonly public_origin?: string | undefined;
  readonly accounts: readonly EmailAccountView[];
  readonly inbound: readonly InboundEmailView[];
  readonly outbound: readonly OutboundEmailView[];
  readonly summary: {
    readonly active_address: string | null;
    readonly inbound_count: number;
    readonly outbound_count: number;
    readonly unhandled_count: number;
  };
}

export interface EmailAccountCreatePayload {
  readonly provider?: EmailProviderKind | undefined;
  readonly address: string;
  readonly display_name?: string | undefined;
  readonly smtp_host?: string | undefined;
  readonly smtp_port?: number | undefined;
  readonly secure?: boolean | undefined;
  readonly username?: string | undefined;
  readonly auth_code: string;
  readonly inbound_enabled?: boolean | undefined;
  readonly webhook_secret?: string | undefined;
  readonly bound_owner_emails?: readonly string[] | undefined;
  readonly owner_auto_route?: boolean | undefined;
}

export interface EmailAccountUpdatePayload {
  readonly provider?: EmailProviderKind | undefined;
  readonly address?: string | undefined;
  readonly display_name?: string | undefined;
  readonly smtp_host?: string | undefined;
  readonly smtp_port?: number | undefined;
  readonly secure?: boolean | undefined;
  readonly username?: string | undefined;
  readonly auth_code?: string | undefined;
  readonly inbound_enabled?: boolean | undefined;
  readonly webhook_secret?: string | undefined;
  readonly clear_webhook_secret?: boolean | undefined;
  readonly bound_owner_emails?: readonly string[] | undefined;
  readonly owner_auto_route?: boolean | undefined;
}

export interface EmailTestConnectionPayload {
  readonly provider?: EmailProviderKind | undefined;
  readonly account_id?: string | undefined;
  readonly address?: string | undefined;
  readonly display_name?: string | undefined;
  readonly smtp_host?: string | undefined;
  readonly smtp_port?: number | undefined;
  readonly secure?: boolean | undefined;
  readonly username?: string | undefined;
  readonly auth_code?: string | undefined;
}

export interface EmailTestConnectionResult {
  readonly ok: boolean;
  readonly code?: string | undefined;
  readonly message: string;
}

export type BackupScope =
  | 'conversations'
  | 'memories'
  | 'settings'
  | 'library_files'
  | 'boards_apps'
  | 'routines'
  | 'plugins';

export interface BackupPreviewScope {
  readonly scope: BackupScope;
  readonly count: number;
  readonly estimated_bytes: number;
}

export interface BackupPreviewPayload {
  readonly total_estimated_bytes: number;
  readonly note: string;
  readonly scopes: readonly BackupPreviewScope[];
}

export interface BackupRestoreResult {
  readonly ok: boolean;
  readonly dry_run: boolean;
  readonly scopes: readonly BackupScope[];
  readonly counts: Readonly<Record<string, number>>;
  readonly restored_at?: string | undefined;
}

export interface HousekeepingReport {
  readonly decayedClaims: number;
  readonly expiredClaims: number;
  readonly prunedNoiseClaims: number;
  readonly deduplicatedClaims: number;
  readonly demotedCoreClaims: number;
  readonly cleanedStreams: number;
  readonly cleanedInvites: number;
  readonly deletedTaskDirs: number;
  readonly deletedLogFiles: number;
  readonly clearedCacheEntries: number;
  readonly diskUsedRatio: number;
  readonly writeProtected: boolean;
}

export interface SystemResetResult {
  readonly ok: boolean;
  readonly reset_at: string;
  readonly keep_models: boolean;
  readonly keep_vault?: boolean | undefined;
}

export type BuiltInSopId =
  'sop.digest.daily' | 'sop.review.weekly' | 'sop.library.triage' | 'sop.reminder.deliver';

export interface BuiltInSopSummary {
  readonly sop_id: BuiltInSopId;
  readonly title_zh: string;
  readonly title_en: string;
  readonly description: string;
}

export type RoutineKind = 'sop' | 'reminder' | 'agent';

export interface RoutineRecord {
  readonly id: string;
  readonly title: string;
  readonly cron_expr: string;
  readonly sop_id: string | null;
  readonly enabled: number;
  readonly next_run_at: string;
  readonly last_run_at?: string | null | undefined;
  readonly last_status?: string | null | undefined;
  readonly kind?: RoutineKind | undefined;
  readonly permission_mode?: 'auto' | 'ask' | undefined;
  readonly worker_adapter?:
    'builtin' | 'acp' | 'a2a' | 'codex' | 'claude_code' | 'http_agent' | undefined;
  readonly target_agent?: string | null | undefined;
  readonly runner_device_id?: string | null | undefined;
  readonly intent?: string | undefined;
  readonly source_text?: string | null | undefined;
  readonly source_message_id?: string | null | undefined;
  readonly goal_id?: string | null | undefined;
  readonly paused_by?: string | null | undefined;
  readonly resume_enabled?: number | null | undefined;
  readonly closed_by_goal?: boolean | undefined;
}

export interface RoutineHistoryEntry {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly summary_md: string | null;
  readonly trigger_source: 'manual' | 'scheduled';
  readonly created_at: string;
  readonly updated_at: string;
}

export interface RoutineDetailPayload {
  readonly routine: RoutineRecord;
  readonly config: {
    readonly intent: string;
    readonly kind: RoutineKind;
    readonly permission_mode: 'auto' | 'ask';
    readonly worker_adapter?:
      'builtin' | 'acp' | 'a2a' | 'codex' | 'claude_code' | 'http_agent' | undefined;
    readonly target_agent?: string | undefined;
    readonly runner_device_id?: string | undefined;
    readonly one_shot: boolean;
    readonly time_zone?: string | undefined;
  };
  readonly history: readonly RoutineHistoryEntry[];
  readonly hidden_by_goal?: boolean | undefined;
}

export type ActivePresence = PresenceState;

export interface ResetPreviewPayload {
  readonly items: ReadonlyArray<{
    readonly kind: string;
    readonly label: string;
    readonly count: number;
  }>;
  readonly vault_unlocked: boolean;
  readonly configured_handles: readonly string[];
  readonly note: string;
  readonly backup_endpoint: string;
}

export type ThreadContextLevel = 'relaxed' | 'normal' | 'crowded';

export interface ThreadContextEpisodeSummary {
  readonly id: string;
  readonly seq: number;
  readonly source: 'model' | 'extractive' | 'legacy_import';
  readonly created_at: string;
  readonly summary_md: string;
}

export interface ThreadContextStatus {
  readonly thread_id: string;
  readonly last_compacted_at: string | null;
  readonly level: ThreadContextLevel;
  readonly episode_count: number;
  readonly pinned_count: number;
  readonly latest_episode: {
    readonly id: string;
    readonly seq: number;
    readonly source: 'model' | 'extractive' | 'legacy_import';
    readonly created_at: string;
    readonly summary_preview: string;
  } | null;
  readonly recent_episodes: readonly ThreadContextEpisodeSummary[];
  readonly budget: {
    readonly totalTokens: number;
    readonly contextWindowTokens: number;
    readonly highWaterTokens: number;
    readonly lowWaterTokens: number;
    readonly hardLimitTokens: number;
    readonly pressureRatio: number;
    readonly level: ThreadContextLevel;
    readonly shouldCompactSoft: boolean;
    readonly shouldCompactHard: boolean;
    readonly frozenPrefixTokens: number;
    readonly directContractTokens: number;
    readonly toolSchemaTokens: number;
    readonly episodeTokens: number;
    readonly pinnedFactTokens: number;
    readonly historyMessageTokens: number;
    readonly recalledClaimTokens: number;
    readonly memoryUpdateTokens: number;
    readonly attachmentTokens: number;
    readonly currentUserTokens: number;
  };
}
