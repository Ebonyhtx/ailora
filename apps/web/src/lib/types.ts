import type { FocusMode, PresenceState } from '@ailora/protocol';

export type LocaleCode = 'zh-CN' | 'en-US';
export type WorkspaceView = 'dialogue' | 'watch' | 'collection';
export type CompanionTab = 'tracks' | 'requests' | 'personality';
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

export interface EphemeralSlipPayload {
  readonly kind: 'choice' | 'multi' | 'theme' | 'approval';
  readonly id: string;
  readonly title?: string | undefined;
  readonly prompt?: string | undefined;
  readonly options?: readonly SlipOption[] | undefined;
  readonly approval_id?: string | undefined;
  readonly connector?: string | undefined;
  readonly destination?: string | undefined;
  readonly risk_tier?: 'low' | 'medium' | 'high' | undefined;
  readonly scope?: 'once' | 'run' | 'always' | undefined;
  readonly expires_at?: string | undefined;
  readonly status?: 'pending' | 'approved' | 'denied' | 'expired' | 'resolved' | undefined;
}

export interface MessageAttachmentRef {
  readonly library_item_id: string;
  readonly title: string;
  readonly mime_type: string;
  readonly artifact_kind: string;
  readonly bytes: number;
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
}

export interface ActiveStreamSnapshot {
  readonly stream_id: string;
  readonly text: string;
  readonly started_at: string;
}

export interface SparkRecord {
  readonly id: string;
  readonly content: string;
  readonly source_thread_id: string | null;
  readonly source_message_id: string | null;
  readonly status: 'captured' | 'triaged' | 'promoted_goal' | 'archived';
  readonly linked_goal_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface GoalRecord {
  readonly id: string;
  readonly kind: 'tracker' | 'goal';
  readonly parent_id: string | null;
  readonly title: string;
  readonly subtitle: string | null;
  readonly status: 'active' | 'done' | 'archived';
  readonly updated_at: string;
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

export interface RunRecord {
  readonly id: string;
  readonly thread_id: string;
  readonly title: string;
  readonly mode: 'sop' | 'react';
  readonly status:
    | 'queued'
    | 'running'
    | 'awaiting_approval'
    | 'paused'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'escalated';
  readonly current_round: number;
  readonly max_rounds: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly completed_at: string | null;
}

export interface RunStepRecord {
  readonly id: string;
  readonly run_id: string;
  readonly step_index: number;
  readonly name: string;
  readonly capability: string;
  readonly status: 'pending' | 'running' | 'succeeded' | 'failed' | 'interrupted';
  readonly error_code: string | null;
  readonly started_at: string;
  readonly finished_at: string | null;
}

export interface RunDetailPayload {
  readonly run: RunRecord;
  readonly steps: readonly RunStepRecord[];
  readonly latest_checkpoint?: {
    readonly state_json: string;
    readonly next_step: string | null;
  } | null;
}

export interface GoalDetailPayload {
  readonly goal: GoalRecord;
  readonly subgoals: readonly GoalRecord[];
  readonly routines: readonly RoutineRecord[];
  readonly activity: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly summary: string;
    readonly status: string;
    readonly created_at: string;
  }>;
}

export interface RequestEntry {
  readonly id: string;
  readonly source_kind: 'approval' | 'card';
  readonly title: string;
  readonly subtitle: string;
  readonly status: 'pending' | 'approved' | 'denied' | 'expired';
  readonly thread_id: string;
  readonly message_id: string;
  readonly approval_id?: string | undefined;
  readonly risk_tier?: 'low' | 'medium' | 'high' | undefined;
  readonly expires_at: string | null;
  readonly created_at: string;
}

export interface BoardConfig {
  readonly html?: string | undefined;
  readonly summary?: string | undefined;
  readonly app_mode?: 'static' | 'interactive' | undefined;
  readonly state?: Record<string, unknown> | undefined;
  readonly data_bindings?: readonly string[] | undefined;
  readonly allowed_actions?: readonly string[] | undefined;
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
  readonly kind: 'html_app' | 'gallery' | 'collection' | 'dashboard' | 'note';
  readonly pinned_to_rail: number;
  readonly sort_order: number;
  readonly config_json: string;
  readonly archived_to_home_at: string | null;
  readonly updated_at: string;
}

export interface LibraryItemRecord {
  readonly id: string;
  readonly source_run_id: string | null;
  readonly title: string;
  readonly artifact_kind:
    'markdown' | 'table' | 'code_diff' | 'mermaid' | 'html_preview' | 'media' | 'file';
  readonly mime_type: string;
  readonly bytes: number;
  readonly tags_json?: string | undefined;
  readonly created_at: string;
}

export interface IdentityDocRecord {
  readonly doc_key: 'IDENTITY.md' | 'SOUL.md' | 'MEMORY.md';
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

export interface UserStateRecord {
  readonly focus_mode: FocusMode;
  readonly timezone: string;
  readonly locale: LocaleCode;
  readonly memory_paused: number;
  readonly interruption_budget_daily: number;
  readonly interrupts_today: number;
}

export interface CapsuleItemRecord {
  readonly id: string;
  readonly kind: 'approval' | 'digest' | 'spark_review' | 'run_alert';
  readonly ref_id: string;
  readonly title: string;
  readonly surface_target: string;
  readonly expires_at: string | null;
}

export interface AttentionCapsulePayload {
  readonly user_state: UserStateRecord;
  readonly capsule_items: readonly CapsuleItemRecord[];
  readonly pending_approvals: readonly ApprovalItem[];
  readonly unreviewed_sparks_count: number;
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
  }>;
}

export interface PairingInvitePayload {
  readonly invite_id: string;
  readonly one_time_secret: string;
  readonly server_x25519_pub: string;
  readonly expires_at: string;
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
export type ModelKind = 'chat' | 'embedding' | 'image';
export type ModelScenario = 'dialogue' | 'creation' | 'steward' | 'watch' | 'quick';
export type ReasoningEffort = 'default' | 'off' | 'low' | 'medium' | 'high';
export type FontScale = 'compact' | 'comfortable' | 'large';

export interface ModelCapabilities {
  readonly vision?: boolean | undefined;
  readonly pdf?: boolean | undefined;
  readonly audio?: boolean | undefined;
  readonly video?: boolean | undefined;
  readonly tools?: boolean | undefined;
  readonly reasoning?: boolean | undefined;
  readonly promptCaching?: boolean | undefined;
}

export interface UiPrefs {
  readonly font_scale: FontScale;
  readonly quiet_hours_enabled: boolean;
  readonly quiet_hours_start: string;
  readonly quiet_hours_end: string;
  readonly proactive_reminders_enabled: boolean;
  readonly max_proactive_per_day: number;
}

export interface ModelRouteConfig {
  readonly provider: ProviderKind;
  readonly modelId: string;
  readonly credentialHandle: string;
  readonly baseUrl?: string | undefined;
  readonly allowPrivateHost?: boolean | undefined;
  readonly apiProtocol?: ApiProtocol | undefined;
  readonly modelKind?: ModelKind | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly capabilities?: ModelCapabilities | undefined;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly inputCostPer1M: number;
  readonly outputCostPer1M: number;
}

export interface ModelProfile {
  readonly id: string;
  readonly name: string;
  readonly provider: ProviderKind;
  readonly modelId: string;
  readonly credentialHandle: string;
  readonly baseUrl?: string | undefined;
  readonly allowPrivateHost?: boolean | undefined;
  readonly apiProtocol?: ApiProtocol | undefined;
  readonly modelKind?: ModelKind | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly capabilities?: ModelCapabilities | undefined;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly inputCostPer1M: number;
  readonly outputCostPer1M: number;
  readonly cacheReadCostPer1M?: number | undefined;
}

export interface ScenarioAssignments {
  readonly dialogue?: string | null | undefined;
  readonly creation?: string | null | undefined;
  readonly steward?: string | null | undefined;
  readonly watch?: string | null | undefined;
  readonly quick?: string | null | undefined;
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

export interface ModelStudioConfig {
  readonly profiles: readonly ModelProfile[];
  readonly defaultProfileId: string | null;
  readonly assignments: ScenarioAssignments;
  readonly scenarioReasoning?:
    Readonly<Partial<Record<ModelScenario, ReasoningEffort>>> | undefined;
  readonly mediaGeneration?: MediaGenerationConfig | null | undefined;
}

export interface TierCatalogConfig {
  readonly fast_cheap?: readonly ModelRouteConfig[] | undefined;
  readonly balanced?: readonly ModelRouteConfig[] | undefined;
  readonly deep?: readonly ModelRouteConfig[] | undefined;
  readonly embedding?: readonly ModelRouteConfig[] | undefined;
}

export interface ModelConfigState {
  readonly vault_unlocked: boolean;
  readonly configured_handles: readonly string[];
  readonly catalog: TierCatalogConfig;
  readonly studio?: ModelStudioConfig | undefined;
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
  readonly workspace_write: 'auto' | 'ask';
  readonly sandbox_exec: 'ask' | 'allow';
  readonly external_message: 'always_ask';
  readonly payment_and_delete: 'always_once';
}

export interface UsagePlaneBreakdownItem {
  readonly plane: string;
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
    readonly cache_hit_rate: number;
    readonly cost_usd: number;
  };
  readonly by_plane: readonly UsagePlaneBreakdownItem[];
  readonly by_model: readonly UsageSummaryItem[];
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
}

export type BuiltInSopId = 'sop.digest.daily' | 'sop.review.weekly' | 'sop.library.triage';

export interface BuiltInSopSummary {
  readonly sop_id: BuiltInSopId;
  readonly title_zh: string;
  readonly title_en: string;
  readonly description: string;
}

export interface RoutineRecord {
  readonly id: string;
  readonly title: string;
  readonly cron_expr: string;
  readonly sop_id: string;
  readonly enabled: number;
  readonly next_run_at: string;
}

export type ActivePresence = PresenceState;
