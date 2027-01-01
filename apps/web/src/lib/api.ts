import {
  ApiErrorEnvelopeSchema,
  RunLiveActivitySchema,
  type AppIconSpec,
  type DeclarativeAnswerPayload,
  type DeclarativeAnswerRecord,
  type DeliveryIntent,
  type EventLogEntry,
  type OutboxMutation,
  type PostThreadMessageAccepted,
  type ProgressState,
  type RunLiveActivity,
  type SystemNotice,
  type TurnErrorState,
  type VoiceConfig,
  type VoiceConfigPatch,
  type VoiceDownloadRequest,
  type VoiceStatusPayload,
} from '@ailora/protocol';
import type { OutboxDispatchResult } from './core/index.js';
import type {
  ActiveStreamSnapshot,
  ApprovalItem,
  ApprovalPolicyState,
  AttentionCapsulePayload,
  BackupPreviewPayload,
  HostExternalAgentsPayload,
  RunnerDevicesPayload,
  RunnerPairingCodePayload,
  BackupRestoreResult,
  BackupScope,
  BoardRecord,
  BrowserBridgePairResponse,
  BrowserBridgeStatusPayload,
  BrowserProviderKind,
  BrowserSessionEventRecord,
  BrowserSessionRecord,
  BrowserSiteStateRecord,
  BundlePreviewDescriptorRecord,
  BuiltInSopId,
  BuiltInSopSummary,
  BundledCatalogPayload,
  CharacterViewState,
  ComposerContextRef,
  DecisionPortConfig,
  DeviceRecord,
  EmailAccountCreatePayload,
  EmailAccountPayload,
  EmailAccountUpdatePayload,
  EmailAccountView,
  EmailTestConnectionPayload,
  EmailTestConnectionResult,
  InboundEmailListPayload,
  FontScale,
  FsEntryRecord,
  FsFilePreview,
  GoalDetailPayload,
  GoalDeleteImpact,
  GoalRecord,
  GoalWorkspaceDiff,
  GoalWorkspaceFileContent,
  GoalWorkspaceSnapshot,
  MessageQuote,
  LibraryItemRevisionDetailRecord,
  LibraryItemRevisionListPayload,
  LibraryItemRevisionRestoreResult,
  HousekeepingReport,
  IdentityDocRecord,
  LibraryItemRecord,
  LocaleCode,
  MessageReceipt,
  MessageRecord,
  ModelConfigState,
  MotionIntensity,
  PairingInvitePayload,
  PersonalVaultItem,
  PersonalVaultPayload,
  PresetAvatarId,
  ApiProtocol,
  ProviderKind,
  ProvidersConfigV2,
  ReasoningEffort,
  RequestDetailPayload,
  RequestEntry,
  RoutineDetailPayload,
  RoutineRecord,
  RunDetailPayload,
  SettingsRuntimeState,
  RunRecord,
  SearchResultPayload,
  SystemResetResult,
  ThreadContextStatus,
  ThreadRecord,
  TriggerBoardActionResult,
  UiPrefs,
  UsageBreakdownPayload,
  UsageRange,
  UserStateRecord,
  VaultCredentialsPayload,
} from './types.js';

export interface PushStatusPayload {
  readonly supported: boolean;
  readonly public_key: string | null;
  readonly subscribed: boolean;
  readonly subscription_count: number;
}

export interface PushSubscribeInput {
  readonly endpoint: string;
  readonly keys: {
    readonly p256dh: string;
    readonly auth: string;
  };
  readonly user_agent?: string | undefined;
}

export interface PushSubscribeResult {
  readonly ok: true;
  readonly subscribed: boolean;
  readonly subscription_count: number;
}

export interface PushTestResult {
  readonly ok: true;
  readonly sent: number;
  readonly failed: number;
  readonly removed: number;
}

export class ApiRequestError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    status: number,
    retryable = false,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.details = details;
  }
}

export interface ApiRequestOptions {
  readonly signal?: AbortSignal | undefined;
}

function withSignal(options?: ApiRequestOptions): RequestInit {
  return options?.signal ? { signal: options.signal } : {};
}

async function requestJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }
  headers.set('x-ailora-client', 'web-pwa');

  const res = await fetch(path, {
    ...init,
    credentials: 'include',
    headers,
  });

  const text = await res.text();
  const parsed = text ? (JSON.parse(text) as unknown) : {};

  if (!res.ok) {
    const errEnv = ApiErrorEnvelopeSchema.safeParse(parsed);
    if (errEnv.success) {
      throw new ApiRequestError(
        errEnv.data.error.code,
        errEnv.data.error.message,
        res.status,
        errEnv.data.error.retryable,
        errEnv.data.error.details ?? {},
      );
    }
    throw new ApiRequestError('ERR_HTTP', `HTTP ${res.status}`, res.status, res.status >= 500);
  }

  return parsed as T;
}

export type PostThreadMessageResponse =
  | PostThreadMessageAccepted
  | {
      readonly accepted?: false | undefined;
      readonly deduplicated: boolean;
      readonly kind: 'durable_run' | 'direct_reply' | 'system_notice' | 'turn_error';
      readonly userMessage: MessageRecord;
      readonly replyMessage?: MessageRecord | undefined;
      readonly run?: RunRecord | undefined;
      readonly streamId?: string | undefined;
      readonly notice?: SystemNotice | undefined;
      readonly error?: TurnErrorState | undefined;
      readonly superseded?: boolean | undefined;
      readonly stopped?: boolean | undefined;
    };

export type DeskBootstrapPayload =
  | {
      readonly paired: false;
      readonly can_bootstrap: boolean;
    }
  | {
      readonly paired: true;
      readonly can_bootstrap: false;
      readonly device_id: string;
      readonly platform: string;
      readonly settings: {
        user_state: UserStateRecord;
        theme_id: string;
        ui_prefs?: UiPrefs;
        runtime?: SettingsRuntimeState;
      };
      readonly character: CharacterViewState;
      readonly threads: { items: ThreadRecord[] };
      readonly active_thread_id: string;
      readonly messages: {
        items: MessageRecord[];
        next_cursor: string | null;
        active_stream?: ActiveStreamSnapshot | null | undefined;
      };
      readonly runs: { items: RunRecord[] };
      readonly requests: { items: RequestEntry[] };
      readonly attention_capsule: AttentionCapsulePayload;
      readonly model_config: ModelConfigState | null;
      readonly model_config_error: string | null;
      readonly browser_sessions: { items: BrowserSessionRecord[] };
      readonly sync_next_seq: number;
    };

function sanitizeLiveActivity(raw: unknown): RunLiveActivity | null {
  if (raw === null || raw === undefined) return null;
  const parsed = RunLiveActivitySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export const ailoraApi = {
  healthz(
    options?: ApiRequestOptions,
  ): Promise<{ ok: boolean; brain: string; active_runs: number }> {
    return requestJson('/healthz', withSignal(options));
  },

  getSessionStatus(options?: ApiRequestOptions): Promise<{
    paired: boolean;
    can_bootstrap: boolean;
    device_id?: string | undefined;
    platform?: string | undefined;
  }> {
    return requestJson('/api/auth/session', withSignal(options));
  },

  getDeskBootstrap(threadId?: string, options?: ApiRequestOptions): Promise<DeskBootstrapPayload> {
    const qs = threadId ? `?thread_id=${encodeURIComponent(threadId)}` : '';
    return requestJson(`/api/desk/bootstrap${qs}`, withSignal(options));
  },

  createPairingInvite(ttlSeconds = 180): Promise<PairingInvitePayload> {
    return requestJson('/api/pairing/invites', {
      method: 'POST',
      body: JSON.stringify({ ttl_seconds: ttlSeconds }),
    });
  },

  redeemPairingInvite(input: {
    invite_id: string;
    one_time_secret: string;
    device_name: string;
  }): Promise<{ device_id: string; sas_code: string; auth_mode: 'cookie' | 'bearer' }> {
    return requestJson('/api/pairing/redeem', {
      method: 'POST',
      body: JSON.stringify({
        invite_id: input.invite_id,
        one_time_secret: input.one_time_secret,
        device_name: input.device_name,
        platform: 'web',
        web_cookie: true,
      }),
    });
  },

  listDevices(options?: ApiRequestOptions): Promise<{ items: DeviceRecord[] }> {
    return requestJson('/api/devices', withSignal(options));
  },

  revokeDevice(id: string): Promise<{ ok: boolean }> {
    return requestJson(`/api/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  listRunnerDevices(options?: ApiRequestOptions): Promise<RunnerDevicesPayload> {
    return requestJson('/api/runner/devices', withSignal(options));
  },

  detectHostExternalAgents(
    refresh = false,
    options?: ApiRequestOptions,
  ): Promise<HostExternalAgentsPayload> {
    return requestJson(
      `/api/runner/host-agents${refresh ? '?refresh=1' : ''}`,
      withSignal(options),
    );
  },

  installHostAgent(
    agentId: string,
    input: { readonly confirmed: true; readonly bridge_only?: boolean | undefined },
  ): Promise<{ readonly job: import('./types.js').HostAgentInstallJobRecord }> {
    return requestJson(`/api/runner/host-agents/${encodeURIComponent(agentId)}/install`, {
      method: 'POST',
      body: JSON.stringify({ confirmed: true, bridge_only: input.bridge_only === true }),
    });
  },

  getHostAgentInstallStatus(
    agentId: string,
  ): Promise<{ readonly job: import('./types.js').HostAgentInstallJobRecord | null }> {
    return requestJson(`/api/runner/host-agents/${encodeURIComponent(agentId)}/install`);
  },

  startHostAgentLogin(
    agentId: string,
    mode: import('./types.js').HostAgentLoginMode,
  ): Promise<{ readonly session: import('./types.js').HostAgentLoginSessionRecord }> {
    return requestJson(`/api/runner/host-agents/${encodeURIComponent(agentId)}/login/start`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    });
  },

  submitHostAgentLogin(
    agentId: string,
    input: {
      readonly session_id?: string | undefined;
      readonly mode?: import('./types.js').HostAgentLoginMode | undefined;
      readonly code?: string | undefined;
      readonly callback_url?: string | undefined;
      readonly api_key?: string | undefined;
      readonly env_var?: import('./types.js').HostAgentCredentialEnvVar | undefined;
    },
  ): Promise<{ readonly session: import('./types.js').HostAgentLoginSessionRecord }> {
    return requestJson(`/api/runner/host-agents/${encodeURIComponent(agentId)}/login/submit`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  getHostAgentLoginStatus(
    agentId: string,
  ): Promise<{ readonly session: import('./types.js').HostAgentLoginSessionRecord | null }> {
    return requestJson(`/api/runner/host-agents/${encodeURIComponent(agentId)}/login/status`);
  },

  cancelHostAgentLogin(
    agentId: string,
    sessionId?: string | undefined,
  ): Promise<{
    readonly ok: boolean;
    readonly session: import('./types.js').HostAgentLoginSessionRecord | null;
  }> {
    return requestJson(`/api/runner/host-agents/${encodeURIComponent(agentId)}/login/cancel`, {
      method: 'POST',
      body: JSON.stringify(sessionId ? { session_id: sessionId } : {}),
    });
  },

  getLocalHostRunnerStatus(): Promise<{
    readonly supported: boolean;
    readonly status: import('./types.js').LocalHostRunnerStatusRecord | null;
  }> {
    return requestJson('/api/runner/local-host/status');
  },

  enableLocalHostRunner(input?: {
    readonly workspaces?: readonly string[] | undefined;
    readonly agents?: readonly string[] | undefined;
    readonly display_name?: string | undefined;
  }): Promise<{
    readonly ok: boolean;
    readonly status: import('./types.js').LocalHostRunnerStatusRecord;
  }> {
    return requestJson('/api/runner/local-host/enable', {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    });
  },

  disableLocalHostRunner(): Promise<{
    readonly ok: boolean;
    readonly status: import('./types.js').LocalHostRunnerStatusRecord;
  }> {
    return requestJson('/api/runner/local-host/disable', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  createRunnerPairingCode(ttlSeconds = 300): Promise<RunnerPairingCodePayload> {
    return requestJson('/api/runner/pairing-codes', {
      method: 'POST',
      body: JSON.stringify({ ttl_seconds: ttlSeconds }),
    });
  },

  revokeRunnerDevice(id: string): Promise<{ ok: boolean; revoked: boolean }> {
    return requestJson(`/api/runner/devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  getAttentionCapsule(options?: ApiRequestOptions): Promise<AttentionCapsulePayload> {
    return requestJson('/api/attention/capsule', withSignal(options));
  },

  getAttentionDigest(options?: ApiRequestOptions): Promise<{
    readonly items: readonly import('./types.js').CapsuleItemRecord[];
    readonly generated_at: string;
  }> {
    return requestJson('/api/attention/digest', withSignal(options));
  },

  dismissAttention(input: { readonly id: string } | { readonly all: true }): Promise<{
    readonly ok: boolean;
    readonly dismissed: number;
    readonly dismissed_ids: readonly string[];
  }> {
    return requestJson('/api/attention/dismiss', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  dismissProgressAttention(threadId?: string): Promise<{
    readonly ok: boolean;
    readonly progress: {
      readonly state: ProgressState;
      readonly activeRunId: string | null;
      readonly threadId: string | null;
      readonly updatedAt: string;
    } | null;
  }> {
    return requestJson('/api/progress/dismiss', {
      method: 'POST',
      body: JSON.stringify(threadId ? { thread_id: threadId } : {}),
    });
  },

  listThreads(
    includeArchived = false,
    options?: ApiRequestOptions,
  ): Promise<{ items: ThreadRecord[] }> {
    return requestJson(
      includeArchived ? '/api/threads?include_archived=1' : '/api/threads',
      withSignal(options),
    );
  },

  createBranchThread(input: {
    title?: string | undefined;
    parent_thread_id?: string | undefined;
    parent_message_id?: string | undefined;
  }): Promise<ThreadRecord> {
    return requestJson('/api/threads', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  patchThread(
    id: string,
    input: {
      title?: string | undefined;
      pinned?: boolean | undefined;
      archived?: boolean | undefined;
    },
  ): Promise<ThreadRecord> {
    return requestJson(`/api/threads/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  deleteThread(id: string): Promise<{ ok: boolean; note?: string | undefined }> {
    return requestJson(`/api/threads/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  listMessages(
    threadId: string,
    cursor?: string,
    limit = 60,
    options?: ApiRequestOptions,
  ): Promise<{
    items: MessageRecord[];
    next_cursor: string | null;
    active_stream?: ActiveStreamSnapshot | null | undefined;
  }> {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (cursor) qs.set('cursor', cursor);
    return requestJson(
      `/api/threads/${encodeURIComponent(threadId)}/messages?${qs.toString()}`,
      withSignal(options),
    );
  },

  getMessageReceipt(messageId: string, options?: ApiRequestOptions): Promise<MessageReceipt> {
    return requestJson(
      `/api/messages/${encodeURIComponent(messageId)}/receipt`,
      withSignal(options),
    );
  },

  getThreadContextStatus(
    threadId: string,
    options?: ApiRequestOptions,
  ): Promise<ThreadContextStatus> {
    return requestJson(
      `/api/threads/${encodeURIComponent(threadId)}/context-status`,
      withSignal(options),
    );
  },

  postMessage(
    threadId: string,
    input: {
      text: string;
      attachments?: ReadonlyArray<{ readonly library_item_id: string }> | undefined;
      refs?: ReadonlyArray<import('./types.js').ComposerContextRef> | undefined;
      quote?: import('./types.js').MessageQuote | undefined;
      client_mutation_id?: string | undefined;
      force_durable_run?: boolean | undefined;
      delivery_intent?: DeliveryIntent | undefined;
    },
  ): Promise<PostThreadMessageResponse> {
    const body = JSON.stringify(input);
    return requestJson(`/api/threads/${encodeURIComponent(threadId)}/messages`, {
      method: 'POST',
      body,
    });
  },

  stopThread(threadId: string): Promise<{ stopped: boolean }> {
    return requestJson(`/api/threads/${encodeURIComponent(threadId)}/stop`, {
      method: 'POST',
      body: '{}',
    });
  },

  listGoals(options?: ApiRequestOptions): Promise<{ items: GoalRecord[] }> {
    return requestJson('/api/goals', withSignal(options));
  },

  createGoal(input: {
    title: string;
    subtitle?: string | null | undefined;
    kind?: 'tracker' | 'goal' | undefined;
    parent_id?: string | null | undefined;
    thread_id?: string | undefined;
  }): Promise<GoalRecord> {
    return requestJson('/api/goals', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  patchGoal(
    id: string,
    input: {
      title?: string | undefined;
      subtitle?: string | null | undefined;
      notes_md?: string | null | undefined;
      kind?: 'tracker' | 'goal' | undefined;
      status?: 'active' | 'done' | 'archived' | undefined;
    },
  ): Promise<GoalRecord> {
    return requestJson(`/api/goals/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  deleteGoal(id: string): Promise<{
    readonly ok: boolean;
    readonly deleted_goal_ids?: readonly string[];
    readonly deleted_routine_ids?: readonly string[];
    readonly deleted_routine_titles?: readonly string[];
  }> {
    return requestJson(`/api/goals/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  getGoalDetail(id: string, options?: ApiRequestOptions): Promise<GoalDetailPayload> {
    return requestJson(`/api/goals/${encodeURIComponent(id)}/detail`, withSignal(options));
  },

  getGoalDeleteImpact(id: string, options?: ApiRequestOptions): Promise<GoalDeleteImpact> {
    return requestJson(`/api/goals/${encodeURIComponent(id)}/delete-impact`, withSignal(options));
  },

  getGoalWorkspace(id: string, options?: ApiRequestOptions): Promise<GoalWorkspaceSnapshot> {
    return requestJson(`/api/goals/${encodeURIComponent(id)}/workspace`, withSignal(options));
  },

  rollbackGoalWorkspace(
    id: string,
    rev: number,
  ): Promise<{
    goal_id: string;
    head_rev: number;
    workspace_thread_id: string | null;
    updated_at: string | null;
    files: GoalWorkspaceSnapshot['files'];
  }> {
    return requestJson(`/api/goals/${encodeURIComponent(id)}/workspace/rollback`, {
      method: 'POST',
      body: JSON.stringify({ rev }),
    });
  },

  getGoalWorkspaceDiff(id: string, fromRev: number, toRev?: number): Promise<GoalWorkspaceDiff> {
    const qs = new URLSearchParams({ from: String(fromRev) });
    if (toRev !== undefined) qs.set('to', String(toRev));
    return requestJson(`/api/goals/${encodeURIComponent(id)}/workspace/diff?${qs.toString()}`);
  },

  goalWorkspaceFileUrl(id: string, filePath: string, rev?: number, download = false): string {
    const qs = new URLSearchParams({ path: filePath });
    if (rev !== undefined) qs.set('rev', String(rev));
    if (download) qs.set('download', '1');
    return `/api/goals/${encodeURIComponent(id)}/workspace/file?${qs.toString()}`;
  },

  async getGoalWorkspaceFileContent(
    id: string,
    filePath: string,
    rev?: number,
  ): Promise<GoalWorkspaceFileContent> {
    const res = await fetch(ailoraApi.goalWorkspaceFileUrl(id, filePath, rev), {
      credentials: 'include',
    });
    if (!res.ok) {
      throw new ApiRequestError('ERR_HTTP', `HTTP ${res.status}`, res.status, res.status >= 500);
    }
    const mimeType = res.headers.get('content-type') ?? 'application/octet-stream';
    const lower = mimeType.toLowerCase();
    const isText =
      lower.startsWith('text/') ||
      lower.includes('json') ||
      lower.includes('xml') ||
      lower.includes('javascript') ||
      lower.includes('svg');
    if (!isText) return { kind: 'binary', mime_type: mimeType };
    const fullText = await res.text();
    const limit = 200_000;
    return {
      kind: 'text',
      mime_type: mimeType,
      text: fullText.slice(0, limit),
      truncated: fullText.length > limit,
    };
  },

  saveGoalWorkspaceFileToCollection(
    id: string,
    input: { path: string; rev?: number | undefined; title?: string | undefined },
  ): Promise<LibraryItemRecord> {
    return requestJson(`/api/goals/${encodeURIComponent(id)}/workspace/save-to-collection`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  listApprovals(options?: ApiRequestOptions): Promise<{ items: ApprovalItem[] }> {
    return requestJson('/api/approvals', withSignal(options));
  },

  listRequests(options?: ApiRequestOptions): Promise<{ items: RequestEntry[] }> {
    return requestJson('/api/requests', withSignal(options));
  },

  listBrowserSessions(
    activeOnly = false,
    options?: ApiRequestOptions,
  ): Promise<{ items: BrowserSessionRecord[] }> {
    return requestJson(
      `/api/browser/sessions${activeOnly ? '?active=1' : ''}`,
      withSignal(options),
    );
  },

  openBrowserSession(input: {
    url?: string | undefined;
    provider?: BrowserProviderKind | undefined;
    tab_id?: string | undefined;
  }): Promise<{ session: BrowserSessionRecord }> {
    return requestJson('/api/browser/sessions', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  getBrowserSession(
    id: string,
    options?: ApiRequestOptions,
  ): Promise<{
    session: BrowserSessionRecord;
    events: BrowserSessionEventRecord[];
  }> {
    return requestJson(`/api/browser/sessions/${encodeURIComponent(id)}`, withSignal(options));
  },

  browserSessionControl(
    id: string,
    action: 'takeover' | 'handback',
    options?: { readonly remember_login?: boolean | undefined },
  ): Promise<{
    ok: boolean;
    session: BrowserSessionRecord;
    resumed_run?: boolean | undefined;
    saved_login_origin?: string | undefined;
  }> {
    return requestJson(`/api/browser/sessions/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      ...(options ? { body: JSON.stringify(options) } : {}),
    });
  },

  stopBrowserSession(id: string): Promise<{ session: BrowserSessionRecord }> {
    return requestJson(`/api/browser/sessions/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    });
  },

  saveBrowserSiteLogin(sessionId: string): Promise<{ item: BrowserSiteStateRecord }> {
    return requestJson(`/api/browser/sessions/${encodeURIComponent(sessionId)}/save-login`, {
      method: 'POST',
    });
  },

  listBrowserSiteStates(options?: ApiRequestOptions): Promise<{ items: BrowserSiteStateRecord[] }> {
    return requestJson('/api/browser/site-states', withSignal(options));
  },

  deleteBrowserSiteState(id: string): Promise<{ ok: boolean }> {
    return requestJson(`/api/browser/site-states/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  getBrowserBridgeStatus(options?: ApiRequestOptions): Promise<BrowserBridgeStatusPayload> {
    return requestJson('/api/browser/bridge/status', withSignal(options));
  },

  createBrowserBridgePair(label?: string): Promise<BrowserBridgePairResponse> {
    return requestJson('/api/browser/bridge/pair', {
      method: 'POST',
      body: JSON.stringify(label ? { label } : {}),
    });
  },

  revokeBrowserBridgeToken(id: string): Promise<{ ok: boolean }> {
    return requestJson(`/api/browser/bridge/tokens/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
    });
  },

  async downloadBrowserExtensionZip(): Promise<{
    readonly blob: Blob;
    readonly filename: string;
  }> {
    const res = await fetch('/api/browser/bridge/extension.zip', {
      method: 'GET',
      credentials: 'include',
      headers: {
        'x-ailora-client': 'web-pwa',
      },
    });
    if (!res.ok) {
      throw new ApiRequestError('ERR_HTTP', `HTTP ${res.status}`, res.status, res.status >= 500);
    }
    const cd = res.headers.get('content-disposition') ?? '';
    const match = /filename="([^"]+)"/.exec(cd);
    const filename = match?.[1] ?? 'ailora-chrome-extension.zip';
    const blob = await res.blob();
    return { blob, filename };
  },

  getRequestDetail(id: string, options?: ApiRequestOptions): Promise<RequestDetailPayload> {
    return requestJson(`/api/requests/${encodeURIComponent(id)}`, withSignal(options));
  },

  resolveCard(
    id: string,
    input: {
      selected_value?: string | undefined;
      selected_label?: string | undefined;
      status?: 'approved' | 'denied' | 'answered' | undefined;
      answers?: Record<string, string | string[]> | undefined;
    },
  ): Promise<{ ok: boolean; id: string; thread_id: string; status: string }> {
    return requestJson(`/api/cards/${encodeURIComponent(id)}/resolve`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  submitDeclarativeAnswer(
    messageId: string,
    blockId: string,
    payload: DeclarativeAnswerPayload,
  ): Promise<{
    ok: boolean;
    receipt_id: string;
    message_id: string;
    thread_id: string;
    block_id: string;
    answer: DeclarativeAnswerRecord;
  }> {
    return requestJson(
      `/api/messages/${encodeURIComponent(messageId)}/declarative-blocks/${encodeURIComponent(blockId)}/answer`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
  },

  decideApproval(
    id: string,
    input: {
      decision: 'approved' | 'denied' | 'changes_requested';
      comment?: string | undefined;
      scope?: 'once';
      remember_offer_id?: string;
      elicitation_content?: Record<string, unknown>;
    },
  ): Promise<ApprovalItem> {
    return requestJson(`/api/approvals/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  decideCheckpoint(
    id: string,
    input: {
      decision: 'approved' | 'changes_requested' | 'rejected';
      comment?: string | undefined;
    },
  ): Promise<{
    ok: boolean;
    checkpoint: import('./types.js').HumanCheckpointRecord;
    run: RunRecord;
  }> {
    return requestJson(`/api/checkpoints/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  dismissApproval(id: string): Promise<ApprovalItem> {
    return requestJson(`/api/approvals/${encodeURIComponent(id)}/dismiss`, {
      method: 'POST',
    });
  },

  reissueApproval(id: string): Promise<{
    ok: boolean;
    approval: ApprovalItem;
    original_approval_id: string;
  }> {
    return requestJson(`/api/approvals/${encodeURIComponent(id)}/reissue`, {
      method: 'POST',
    });
  },

  listAuthorizations(
    options?: ApiRequestOptions,
  ): Promise<import('./types.js').AuthorizationListResponse> {
    return requestJson('/api/authorizations', withSignal(options));
  },

  revokeAuthorization(id: string): Promise<{
    ok: boolean;
    id: string;
    kind: 'autonomy_grant';
    revoked_at: string;
  }> {
    return requestJson(`/api/authorizations/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
    });
  },

  resetPermissions(): Promise<{
    ok: boolean;
    revoked_autonomy_grants: number;
    revoked_preapprovals: number;
    reset_connector_policies: number;
    approval_policy: import('./types.js').ApprovalPolicyState;
  }> {
    return requestJson('/api/permissions/reset', { method: 'POST' });
  },

  revokeApproval(id: string): Promise<ApprovalItem> {
    return requestJson(`/api/approvals/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
    });
  },

  listPreapprovals(): Promise<{ items: import('./types.js').PreapprovalItem[] }> {
    return requestJson('/api/preapprovals');
  },

  revokePreapproval(id: string): Promise<import('./types.js').PreapprovalItem> {
    return requestJson(`/api/preapprovals/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
    });
  },

  decideRoutineSetup(
    cardId: string,
    decision: 'allow_auto' | 'ask_first' | 'cancel',
  ): Promise<{ ok: boolean; decision: string; routine_id: string | null }> {
    return requestJson(`/api/routines/setup/${encodeURIComponent(cardId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    });
  },

  getApprovalPolicy(options?: ApiRequestOptions): Promise<ApprovalPolicyState> {
    return requestJson('/api/approval-policy', withSignal(options));
  },

  patchApprovalPolicy(patch: {
    web_fetch?: 'auto' | 'ask' | undefined;
  }): Promise<ApprovalPolicyState> {
    return requestJson('/api/approval-policy', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  async listRuns(options?: ApiRequestOptions): Promise<{ items: RunRecord[] }> {
    const payload = await requestJson<{ items: RunRecord[] }>('/api/runs', withSignal(options));
    return {
      items: (payload.items ?? []).map((item) =>
        item.live_activity === undefined
          ? item
          : {
              ...item,
              live_activity:
                item.status === 'running' ? sanitizeLiveActivity(item.live_activity) : null,
            },
      ),
    };
  },

  async getRunDetails(id: string, options?: ApiRequestOptions): Promise<RunDetailPayload> {
    const payload = await requestJson<RunDetailPayload>(
      `/api/runs/${encodeURIComponent(id)}`,
      withSignal(options),
    );
    if (payload.live_activity === undefined) return payload;
    return {
      ...payload,
      live_activity:
        payload.run?.status === 'running' ? sanitizeLiveActivity(payload.live_activity) : null,
    };
  },

  stopRun(id: string): Promise<RunRecord> {
    return requestJson(`/api/runs/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
      body: '{}',
    });
  },

  pauseRun(id: string): Promise<{ readonly ok: boolean; readonly run: RunRecord }> {
    return requestJson(`/api/runs/${encodeURIComponent(id)}/pause`, {
      method: 'POST',
      body: '{}',
    });
  },

  resumeRun(
    id: string,
    input?: {
      readonly mode?: 'resume' | 'redo' | undefined;
      readonly instruction?: string | undefined;
    },
  ): Promise<{
    readonly ok: boolean;
    readonly run: RunRecord;
    readonly source_run_id: string;
    readonly mode: 'resume' | 'redo';
  }> {
    return requestJson(`/api/runs/${encodeURIComponent(id)}/resume`, {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    });
  },

  steerRun(
    id: string,
    instruction: string,
  ): Promise<{ ok: boolean; run_id: string; signal_id: string }> {
    return requestJson(`/api/runs/${encodeURIComponent(id)}/steer`, {
      method: 'POST',
      body: JSON.stringify({ instruction }),
    });
  },

  listBoards(options?: ApiRequestOptions): Promise<{ items: BoardRecord[] }> {
    return requestJson('/api/boards', withSignal(options));
  },

  patchBoard(
    id: string,
    input: {
      title?: string | undefined;
      icon?: string | undefined;
      app_icon?: AppIconSpec | null | undefined;
      pinned_to_rail?: boolean | undefined;
      sort_order?: number | undefined;
      archived_to_home_at?: string | null | undefined;
      state?: Record<string, unknown> | undefined;
      state_replace?: boolean | undefined;
      delete_keys?: readonly string[] | undefined;
    },
  ): Promise<BoardRecord> {
    return requestJson(`/api/boards/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  triggerBoardAction(boardId: string, actionId: string): Promise<TriggerBoardActionResult> {
    return requestJson(
      `/api/boards/${encodeURIComponent(boardId)}/actions/${encodeURIComponent(actionId)}`,
      { method: 'POST', body: '{}' },
    );
  },

  reorderBoards(ordered_ids: readonly string[]): Promise<{ items: BoardRecord[] }> {
    return requestJson('/api/boards/reorder', {
      method: 'POST',
      body: JSON.stringify({ ordered_ids }),
    });
  },

  deleteBoard(
    id: string,
    options?: { permanent?: boolean | undefined },
  ): Promise<{
    ok: boolean;
    trashed?: boolean | undefined;
    deleted_library_item_id?: string | null | undefined;
    deleted_library_item_ids?: readonly string[] | undefined;
  }> {
    const qs = options?.permanent ? '?permanent=true' : '';
    return requestJson(`/api/boards/${encodeURIComponent(id)}${qs}`, { method: 'DELETE' });
  },

  async restoreBoard(id: string): Promise<BoardRecord> {
    const res = await requestJson<
      BoardRecord | { readonly ok?: boolean | undefined; readonly board?: BoardRecord | undefined }
    >(`/api/boards/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
      body: '{}',
    });
    if (res && typeof res === 'object' && 'board' in res && res.board) {
      return res.board;
    }
    return res as BoardRecord;
  },

  promoteLibraryItemToBoard(id: string): Promise<BoardRecord> {
    return requestJson(`/api/library/${encodeURIComponent(id)}/promote-board`, {
      method: 'POST',
      body: '{}',
    });
  },

  listLibrary(options?: ApiRequestOptions): Promise<{ items: LibraryItemRecord[] }> {
    return requestJson('/api/library', withSignal(options));
  },

  async uploadLibraryFile(
    file: File,
    customTitle?: string,
    source: 'chat' | 'library' = 'library',
  ): Promise<LibraryItemRecord> {
    const fd = new FormData();
    fd.append('file', file);
    if (customTitle) fd.append('title', customTitle);
    fd.append('source', source);
    const res = await fetch('/api/library/upload', {
      method: 'POST',
      credentials: 'include',
      headers: { 'x-ailora-client': 'web-pwa' },
      body: fd,
    });
    if (!res.ok) {
      throw new ApiRequestError('ERR_UPLOAD', 'ERR_UPLOAD', res.status);
    }
    return (await res.json()) as LibraryItemRecord;
  },

  uploadLibraryText(input: {
    title: string;
    mime_type: string;
    content_text: string;
  }): Promise<LibraryItemRecord> {
    return requestJson('/api/library/upload', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async getLibraryRawText(id: string): Promise<string> {
    const res = await fetch(`/api/library/${encodeURIComponent(id)}/raw`, {
      credentials: 'include',
    });
    if (!res.ok) throw new ApiRequestError('ERR_HTTP', `HTTP ${res.status}`, res.status);
    return res.text();
  },

  getLibraryPreview(id: string): Promise<import('./types.js').OfficePreviewPayload> {
    return requestJson(`/api/library/${encodeURIComponent(id)}/preview`);
  },

  getBundlePreview(id: string): Promise<BundlePreviewDescriptorRecord> {
    return requestJson(`/api/library/${encodeURIComponent(id)}/bundle-preview`);
  },

  updateLibraryItem(
    id: string,
    input: { title?: string | undefined; content_text?: string | undefined },
  ): Promise<LibraryItemRecord> {
    return requestJson(`/api/library/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  },

  listLibraryRevisions(id: string): Promise<LibraryItemRevisionListPayload> {
    return requestJson(`/api/library/${encodeURIComponent(id)}/revisions`);
  },

  getLibraryRevision(
    id: string,
    rev: number,
  ): Promise<{
    readonly item_id: string;
    readonly revision: LibraryItemRevisionDetailRecord;
  }> {
    return requestJson(
      `/api/library/${encodeURIComponent(id)}/revisions/${encodeURIComponent(String(rev))}`,
    );
  },

  restoreLibraryRevision(id: string, rev: number): Promise<LibraryItemRevisionRestoreResult> {
    return requestJson(
      `/api/library/${encodeURIComponent(id)}/revisions/${encodeURIComponent(String(rev))}/restore`,
      { method: 'POST', body: '{}' },
    );
  },

  deleteLibraryItem(
    id: string,
    options?: { permanent?: boolean | undefined },
  ): Promise<{ ok: boolean; trashed?: boolean | undefined }> {
    const qs = options?.permanent ? '?permanent=true' : '';
    return requestJson(`/api/library/${encodeURIComponent(id)}${qs}`, { method: 'DELETE' });
  },

  listLibraryTrash(options?: ApiRequestOptions): Promise<import('./types.js').TrashListPayload> {
    return requestJson('/api/library/trash', withSignal(options));
  },

  async restoreLibraryItem(id: string): Promise<LibraryItemRecord> {
    const res = await requestJson<
      | LibraryItemRecord
      | { readonly ok?: boolean | undefined; readonly item?: LibraryItemRecord | undefined }
    >(`/api/library/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
      body: '{}',
    });
    if (res && typeof res === 'object' && 'item' in res && res.item) {
      return res.item;
    }
    return res as LibraryItemRecord;
  },

  emptyLibraryTrash(): Promise<{
    ok: boolean;
    deleted_library_count: number;
    deleted_board_count: number;
  }> {
    return requestJson('/api/library/trash/empty', {
      method: 'POST',
      body: '{}',
    });
  },

  listFsTree(path = '/'): Promise<{
    root_label: string;
    path: string;
    entries: FsEntryRecord[];
  }> {
    return requestJson(`/api/fs/tree?path=${encodeURIComponent(path)}`);
  },

  readFsPreview(path: string): Promise<FsFilePreview> {
    return requestJson(`/api/fs/read?path=${encodeURIComponent(path)}`);
  },

  listIdentityDocs(options?: ApiRequestOptions): Promise<{ items: IdentityDocRecord[] }> {
    return requestJson('/api/identity/files', withSignal(options));
  },

  updateIdentityDoc(
    name: IdentityDocRecord['doc_key'],
    content_md: string,
  ): Promise<{ doc: IdentityDocRecord; undo_available?: boolean; diff_md?: string }> {
    return requestJson(`/api/identity/files/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify({ content_md }),
    });
  },

  undoIdentityDoc(
    name: IdentityDocRecord['doc_key'],
  ): Promise<{ ok: boolean; doc?: IdentityDocRecord }> {
    return requestJson(`/api/identity/files/${encodeURIComponent(name)}/undo`, {
      method: 'POST',
      body: '{}',
    });
  },

  decidePersonalityProposal(
    id: string,
    decision: 'approve' | 'reject',
  ): Promise<{ status: string; proposal?: Record<string, unknown> }> {
    return requestJson(`/api/identity/proposals/${encodeURIComponent(id)}/decide`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    });
  },

  search(q: string, options?: ApiRequestOptions): Promise<SearchResultPayload> {
    const qs = new URLSearchParams({ q });
    return requestJson(`/api/search?${qs.toString()}`, withSignal(options));
  },

  bulkLibrary(input: {
    action: 'trash' | 'restore' | 'permanent_delete';
    board_ids?: readonly string[] | undefined;
    library_item_ids?: readonly string[] | undefined;
  }): Promise<{
    ok: boolean;
    action: 'trash' | 'restore' | 'permanent_delete';
    succeeded: number;
    failed: number;
    boards: ReadonlyArray<{ id: string; ok: boolean; error?: string | undefined }>;
    library_items: ReadonlyArray<{ id: string; ok: boolean; error?: string | undefined }>;
  }> {
    return requestJson('/api/library/bulk', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  getSettings(options?: ApiRequestOptions): Promise<{
    user_state: UserStateRecord;
    theme_id: string;
    ui_prefs?: UiPrefs;
    runtime?: SettingsRuntimeState;
  }> {
    return requestJson('/api/settings', withSignal(options));
  },

  patchSettings(input: {
    locale?: LocaleCode | undefined;
    timezone?: string | undefined;
    memory_paused?: boolean | undefined;
    theme_id?: string | undefined;
    font_scale?: FontScale | undefined;
    motion_intensity?: MotionIntensity | undefined;
    quiet_hours_enabled?: boolean | undefined;
    quiet_hours_start?: string | undefined;
    quiet_hours_end?: string | undefined;
    proactive_reminders_enabled?: boolean | undefined;
    max_proactive_per_day?: number | undefined;
    heartbeat_enabled?: boolean | undefined;
    heartbeat_checks_per_day?: number | undefined;
    auto_approve_personality_edits?: boolean | undefined;
    show_receipt_entry?: boolean | undefined;
  }): Promise<{ ok: boolean; ui_prefs?: UiPrefs }> {
    return requestJson('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  getVaultCredentials(options?: ApiRequestOptions): Promise<VaultCredentialsPayload> {
    return requestJson('/api/vault/credentials', withSignal(options));
  },

  runHousekeeping(): Promise<{ ok: boolean; report: HousekeepingReport }> {
    return requestJson('/api/steward/housekeeping', { method: 'POST' });
  },

  getCharacter(options?: ApiRequestOptions): Promise<CharacterViewState> {
    return requestJson('/api/character', withSignal(options));
  },

  patchCharacter(input: {
    display_name?: string | undefined;
    preset_id?: PresetAvatarId | undefined;
    restore_default_avatar?: boolean | undefined;
    video_companion_enabled?: boolean | undefined;
    style_note?: string | undefined;
  }): Promise<CharacterViewState> {
    return requestJson('/api/character', {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  getModelConfig(options?: ApiRequestOptions): Promise<ModelConfigState> {
    return requestJson('/api/models/config', withSignal(options));
  },

  getDecisionPortSettings(): Promise<{
    config: DecisionPortConfig;
    vault_unlocked: boolean;
  }> {
    return requestJson('/api/settings/decision-port');
  },

  saveDecisionPortSettings(config: DecisionPortConfig): Promise<{
    config: DecisionPortConfig;
    vault_unlocked: boolean;
  }> {
    return requestJson('/api/settings/decision-port', {
      method: 'PUT',
      body: JSON.stringify(config),
    });
  },

  saveModelConfig(input: {
    providers_v2: ProvidersConfigV2;
    inline_secrets?: Record<string, string> | undefined;
  }): Promise<{ ok: boolean } & ModelConfigState> {
    return requestJson('/api/models/config', {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  },

  unlockVault(
    master_key: string,
  ): Promise<{ vault_unlocked: boolean; configured_handles: string[] }> {
    return requestJson('/api/models/vault/unlock', {
      method: 'POST',
      body: JSON.stringify({ master_key }),
    });
  },

  saveCredential(
    handle: string,
    secret: string,
  ): Promise<{ ok: boolean; configured_handles: string[] }> {
    return requestJson('/api/models/credentials', {
      method: 'PUT',
      body: JSON.stringify({ handle, secret }),
    });
  },

  deleteCredential(alias: string): Promise<{ ok: boolean; configured_handles: string[] }> {
    return requestJson(`/api/models/credentials/${encodeURIComponent(alias)}`, {
      method: 'DELETE',
    });
  },

  quickSetupModel(input: {
    provider: ProviderKind;
    api_key?: string | undefined;
    model_id: string;
    base_url?: string | undefined;
    allow_private_host?: boolean | undefined;
    api_protocol?: ApiProtocol | undefined;
    reasoning_effort?: ReasoningEffort | undefined;
  }): Promise<{ ok: boolean } & ModelConfigState> {
    return requestJson('/api/models/quick-setup', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  testModelConnection(input?: {
    profile_id?: string | undefined;
    provider?: ProviderKind | undefined;
    api_protocol?: ApiProtocol | undefined;
    model_id?: string | undefined;
    credential_handle?: string | undefined;
    api_key?: string | undefined;
    base_url?: string | undefined;
    allow_private_host?: boolean | undefined;
    reasoning_effort?: ReasoningEffort | undefined;
    reasoning_levels?: readonly ReasoningEffort[] | undefined;
    reasoning_param_map?: string | undefined;
  }): Promise<{
    ok: boolean;
    model?: string | undefined;
    provider?: string | undefined;
    latency_ms?: number | undefined;
    message?: string | undefined;
  }> {
    return requestJson('/api/models/test', {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    });
  },

  getUsageBreakdown(
    range: UsageRange = '30d',
    options?: ApiRequestOptions,
  ): Promise<UsageBreakdownPayload> {
    return requestJson(
      `/api/usage/summary?range=${encodeURIComponent(range)}`,
      withSignal(options),
    );
  },

  getSettingsCatalog(options?: ApiRequestOptions): Promise<BundledCatalogPayload> {
    return requestJson('/api/settings/catalog', withSignal(options));
  },

  listPersonalVault(options?: ApiRequestOptions): Promise<PersonalVaultPayload> {
    return requestJson('/api/personal-vault', withSignal(options));
  },

  createPersonalVaultItem(input: {
    name: string;
    site_url?: string | undefined;
    username?: string | undefined;
    secret: string;
    notes?: string | undefined;
  }): Promise<{ item: PersonalVaultItem }> {
    return requestJson('/api/personal-vault', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  updatePersonalVaultItem(
    id: string,
    input: {
      name?: string | undefined;
      site_url?: string | undefined;
      username?: string | undefined;
      secret?: string | undefined;
      notes?: string | null | undefined;
    },
  ): Promise<{ item: PersonalVaultItem }> {
    return requestJson(`/api/personal-vault/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  deletePersonalVaultItem(id: string): Promise<{ ok: boolean; id: string }> {
    return requestJson(`/api/personal-vault/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  listEmailAccounts(options?: ApiRequestOptions): Promise<EmailAccountPayload> {
    return requestJson('/api/email-accounts', withSignal(options));
  },

  listInboundEmails(options?: {
    readonly accountId?: string | undefined;
    readonly limit?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<InboundEmailListPayload> {
    const params = new URLSearchParams();
    if (options?.accountId) params.set('account_id', options.accountId);
    if (options?.limit) params.set('limit', String(options.limit));
    const qs = params.toString();
    return requestJson(`/api/email-accounts/inbound${qs ? `?${qs}` : ''}`, withSignal(options));
  },

  getMailbox(options?: {
    readonly accountId?: string | undefined;
    readonly limit?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<import('./types.js').MailboxPayload> {
    const params = new URLSearchParams();
    if (options?.accountId) params.set('account_id', options.accountId);
    if (options?.limit) params.set('limit', String(options.limit));
    const qs = params.toString();
    return requestJson(`/api/mailbox${qs ? `?${qs}` : ''}`, withSignal(options));
  },

  openMailboxInboundBranch(
    inboundId: string,
  ): Promise<{ readonly ok: boolean; readonly thread_id: string; readonly created: boolean }> {
    return requestJson(`/api/mailbox/inbound/${encodeURIComponent(inboundId)}/open-branch`, {
      method: 'POST',
    });
  },

  deleteMailboxInbound(inboundId: string): Promise<{
    readonly ok: true;
    readonly deleted_count: number;
    readonly deleted_ids: readonly string[];
  }> {
    return requestJson(`/api/mailbox/inbound/${encodeURIComponent(inboundId)}`, {
      method: 'DELETE',
    });
  },

  batchDeleteMailboxInbound(ids: readonly string[]): Promise<{
    readonly ok: true;
    readonly deleted_count: number;
    readonly deleted_ids: readonly string[];
  }> {
    return requestJson('/api/mailbox/inbound/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
  },

  deleteMailboxOutbound(outboundId: string): Promise<{
    readonly ok: true;
    readonly deleted_count: number;
    readonly deleted_ids: readonly string[];
  }> {
    return requestJson(`/api/mailbox/outbound/${encodeURIComponent(outboundId)}`, {
      method: 'DELETE',
    });
  },

  batchDeleteMailboxOutbound(ids: readonly string[]): Promise<{
    readonly ok: true;
    readonly deleted_count: number;
    readonly deleted_ids: readonly string[];
  }> {
    return requestJson('/api/mailbox/outbound/batch-delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
  },

  createEmailAccount(input: EmailAccountCreatePayload): Promise<{ item: EmailAccountView }> {
    return requestJson('/api/email-accounts', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  updateEmailAccount(
    id: string,
    input: EmailAccountUpdatePayload,
  ): Promise<{ item: EmailAccountView }> {
    return requestJson(`/api/email-accounts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  deleteEmailAccount(id: string): Promise<{ ok: boolean; id: string }> {
    return requestJson(`/api/email-accounts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  testEmailAccount(input: EmailTestConnectionPayload): Promise<EmailTestConnectionResult> {
    return requestJson('/api/email-accounts/test', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  listPlugins(
    options?: ApiRequestOptions,
  ): Promise<{ items: import('./types.js').PluginRecord[] }> {
    return requestJson('/api/plugins', withSignal(options));
  },

  getPlugin(name: string, options?: ApiRequestOptions): Promise<import('./types.js').PluginRecord> {
    return requestJson(`/api/plugins/${encodeURIComponent(name)}`, withSignal(options));
  },

  importPlugin(input: {
    readonly source: 'url' | 'upload' | 'directory';
    readonly url?: string | undefined;
    readonly sha256?: string | undefined;
    readonly filename?: string | undefined;
    readonly archive_base64?: string | undefined;
    readonly directory_path?: string | undefined;
  }): Promise<import('./types.js').PluginStagePreview> {
    return requestJson('/api/plugins/import', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  confirmPluginImport(
    ticketId: string,
    decision: 'confirm' | 'cancel',
  ): Promise<{
    readonly ok: boolean;
    readonly cancelled: boolean;
    readonly plugin?: import('./types.js').PluginRecord;
    readonly ticket_id?: string;
  }> {
    return requestJson('/api/plugins/confirm', {
      method: 'POST',
      body: JSON.stringify({ ticket_id: ticketId, decision }),
    });
  },

  setPluginEnabled(
    name: string,
    enabled: boolean,
  ): Promise<{ readonly ok: boolean; readonly plugin: import('./types.js').PluginRecord }> {
    return requestJson(
      `/api/plugins/${encodeURIComponent(name)}/${enabled ? 'enable' : 'disable'}`,
      {
        method: 'POST',
        body: '{}',
      },
    );
  },

  deletePlugin(name: string): Promise<{ readonly ok: boolean; readonly name: string }> {
    return requestJson(`/api/plugins/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    });
  },

  pluginComponentAction(
    name: string,
    type: import('./types.js').PluginComponentType,
    key: string,
    action: 'approve' | 'revoke' | 'enable' | 'disable' | 'rollback' | 'restore',
  ): Promise<{ readonly ok: boolean; readonly plugin: import('./types.js').PluginRecord }> {
    return requestJson(
      `/api/plugins/${encodeURIComponent(name)}/components/${encodeURIComponent(type)}/${encodeURIComponent(key)}/${action}`,
      { method: 'POST', body: '{}' },
    );
  },

  patchPluginComponent(
    name: string,
    key: string,
    patch: {
      readonly elicitation_policy?: 'deny' | 'approval_gated' | undefined;
      readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
    },
  ): Promise<{ readonly ok: boolean; readonly plugin: import('./types.js').PluginRecord }> {
    return requestJson(
      `/api/plugins/${encodeURIComponent(name)}/components/${encodeURIComponent(key)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
  },

  auditPlugins(): Promise<import('./types.js').PluginAuditResult> {
    return requestJson('/api/plugins/audit', { method: 'POST', body: '{}' });
  },

  decidePluginCard(
    cardId: string,
    decision: 'confirm' | 'cancel',
    options?: import('./types.js').PluginCardDecideOptions,
  ): Promise<{
    readonly ok: boolean;
    readonly decision: string;
    readonly card_id: string;
    readonly plugin_name?: string | null;
    readonly applied?: boolean;
    readonly cancelled?: boolean;
  }> {
    return requestJson(`/api/plugins/setup/${encodeURIComponent(cardId)}/decide`, {
      method: 'POST',
      body: JSON.stringify({
        decision,
        ...(options?.approve_sandbox_shell !== undefined
          ? { approve_sandbox_shell: options.approve_sandbox_shell }
          : {}),
        ...(options?.approved_egress_domains !== undefined
          ? { approved_egress_domains: options.approved_egress_domains }
          : {}),
      }),
    });
  },

  listMcpServers(
    options?: ApiRequestOptions,
  ): Promise<{ items: import('./types.js').McpServerRecord[] }> {
    return requestJson('/api/mcp-servers', withSignal(options));
  },

  createMcpServer(input: {
    readonly name: string;
    readonly transport: import('./types.js').McpTransportKind;
    readonly endpoint_or_cmd: string;
    readonly args?: readonly string[] | undefined;
    readonly cwd?: string | undefined;
    readonly env?: Readonly<Record<string, string>> | undefined;
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly allowlist?: readonly string[] | undefined;
    readonly credential_handle?: string | undefined;
    readonly credential_handles?: readonly string[] | undefined;
    readonly auth_mode?: 'none' | 'surrogate_header' | 'oauth2_pkce' | undefined;
    readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
    readonly elicitation_policy?: 'deny' | 'approval_gated' | undefined;
    readonly confirmed?: boolean | undefined;
  }): Promise<import('./types.js').McpServerRecord> {
    return requestJson('/api/mcp-servers', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  patchMcpServer(
    id: string,
    input: {
      readonly name?: string | undefined;
      readonly enabled?: boolean | undefined;
      readonly transport?: import('./types.js').McpTransportKind | undefined;
      readonly endpoint_or_cmd?: string | undefined;
      readonly args?: readonly string[] | undefined;
      readonly cwd?: string | null | undefined;
      readonly env?: Readonly<Record<string, string>> | undefined;
      readonly headers?: Readonly<Record<string, string>> | undefined;
      readonly allowlist?: readonly string[] | undefined;
      readonly auth_mode?: 'none' | 'surrogate_header' | 'oauth2_pkce' | undefined;
      readonly credential_handle?: string | null | undefined;
      readonly credential_handles?: readonly string[] | undefined;
      readonly default_risk_tier?: 'low' | 'medium' | 'high' | undefined;
      readonly elicitation_policy?: 'deny' | 'approval_gated' | undefined;
      readonly tool_overrides?:
        Readonly<Record<string, import('./types.js').McpToolOverride>> | undefined;
      readonly confirmed?: boolean | undefined;
    },
  ): Promise<import('./types.js').McpServerRecord> {
    return requestJson(`/api/mcp-servers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  deleteMcpServer(id: string): Promise<{ ok: boolean; id: string }> {
    return requestJson(`/api/mcp-servers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  testMcpServer(id: string): Promise<import('./types.js').McpInspectPayload> {
    return requestJson(`/api/mcp-servers/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      body: '{}',
    });
  },

  reconnectMcpServer(id: string): Promise<import('./types.js').McpInspectPayload> {
    return requestJson(`/api/mcp-servers/${encodeURIComponent(id)}/reconnect`, {
      method: 'POST',
      body: '{}',
    });
  },

  inspectMcpServer(id: string): Promise<import('./types.js').McpInspectPayload> {
    return requestJson(`/api/mcp-servers/${encodeURIComponent(id)}/inspect`, {
      method: 'POST',
      body: '{}',
    });
  },

  previewSystemReset(): Promise<import('./types.js').ResetPreviewPayload> {
    return requestJson('/api/system/reset/preview');
  },

  systemReset(input: {
    confirm: 'RESET';
    keep_models: boolean;
    keep_vault?: boolean | undefined;
  }): Promise<SystemResetResult> {
    return requestJson('/api/system/reset', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  listRoutines(
    options?: ApiRequestOptions,
  ): Promise<{ built_in_sops: BuiltInSopSummary[]; routines: RoutineRecord[] }> {
    return requestJson('/api/routines', withSignal(options));
  },

  getRoutineDetail(id: string, options?: ApiRequestOptions): Promise<RoutineDetailPayload> {
    return requestJson(`/api/routines/${encodeURIComponent(id)}/detail`, withSignal(options));
  },

  createRoutine(input: {
    title: string;
    cron_expr: string;
    sop_id?: BuiltInSopId | undefined;
    kind?: 'sop' | 'reminder' | 'agent' | undefined;
    intent?: string | undefined;
    goal_id?: string | null | undefined;
    thread_id?: string | undefined;
    worker_adapter?: 'builtin' | 'acp' | 'a2a' | undefined;
    target_agent?: string | null | undefined;
    runner_device_id?: string | null | undefined;
  }): Promise<RoutineRecord> {
    return requestJson('/api/routines', {
      method: 'POST',
      body: JSON.stringify({
        title: input.title,
        cron_expr: input.cron_expr,
        ...(input.sop_id ? { sop_id: input.sop_id } : {}),
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.intent ? { intent: input.intent } : {}),
        ...(input.goal_id ? { goal_id: input.goal_id } : {}),
        ...(input.thread_id ? { thread_id: input.thread_id } : {}),
        ...(input.worker_adapter ? { worker_adapter: input.worker_adapter } : {}),
        ...(input.target_agent !== undefined ? { target_agent: input.target_agent } : {}),
        ...(input.runner_device_id !== undefined
          ? { runner_device_id: input.runner_device_id }
          : {}),
      }),
    });
  },

  updateRoutine(
    id: string,
    patch: {
      enabled?: boolean | undefined;
      permission_mode?: 'auto' | 'ask' | undefined;
      title?: string | undefined;
      goal_id?: string | null | undefined;
      worker_adapter?: 'builtin' | 'acp' | 'a2a' | undefined;
      target_agent?: string | null | undefined;
      runner_device_id?: string | null | undefined;
    },
  ): Promise<RoutineRecord> {
    return requestJson(`/api/routines/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  triggerRoutine(id: string): Promise<{ run: RunRecord }> {
    return requestJson(`/api/routines/${encodeURIComponent(id)}/trigger`, {
      method: 'POST',
    });
  },

  deleteRoutine(id: string): Promise<{ ok: boolean }> {
    return requestJson(`/api/routines/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  triggerRoutineSop(sop_id: BuiltInSopId, thread_id?: string): Promise<{ run: RunRecord }> {
    return requestJson('/api/routines/trigger', {
      method: 'POST',
      body: JSON.stringify({ sop_id, ...(thread_id ? { thread_id } : {}) }),
    });
  },

  exportBackup(): Promise<Record<string, unknown>> {
    return requestJson('/api/backup/export');
  },

  previewBackup(options?: ApiRequestOptions): Promise<BackupPreviewPayload> {
    return requestJson('/api/backup/preview', withSignal(options));
  },

  async exportBackupZip(scopes: readonly BackupScope[]): Promise<{
    readonly blob: Blob;
    readonly filename: string;
  }> {
    const res = await fetch('/api/backup/export', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'content-type': 'application/json',
        'x-ailora-client': 'web-pwa',
      },
      body: JSON.stringify({ scopes, format: 'zip' }),
    });
    if (!res.ok) {
      throw new ApiRequestError('ERR_HTTP', `HTTP ${res.status}`, res.status, res.status >= 500);
    }
    const cd = res.headers.get('content-disposition') ?? '';
    const match = /filename="([^"]+)"/.exec(cd);
    const filename = match?.[1] ?? `ailora-backup-${new Date().toISOString().slice(0, 10)}.zip`;
    const blob = await res.blob();
    return { blob, filename };
  },

  async exportBackupEncrypted(
    scopes: readonly BackupScope[],
    passphrase: string,
  ): Promise<{
    readonly blob: Blob;
    readonly filename: string;
  }> {
    const res = await requestJson<{
      readonly schema_version: string;
      readonly format: string;
      readonly filename: string;
      readonly envelope: Record<string, unknown>;
    }>('/api/backup/export', {
      method: 'POST',
      body: JSON.stringify({ scopes, format: 'encrypted', passphrase }),
    });
    const filename =
      res.filename || `ailora-backup-${new Date().toISOString().slice(0, 10)}.enc.json`;
    const blob = new Blob(
      [
        JSON.stringify(
          {
            schema_version: res.schema_version,
            format: res.format,
            envelope: res.envelope,
          },
          null,
          2,
        ),
      ],
      { type: 'application/json' },
    );
    return { blob, filename };
  },

  restoreBackup(bundle: Record<string, unknown>): Promise<BackupRestoreResult> {
    return requestJson('/api/backup/restore', {
      method: 'POST',
      body: JSON.stringify(bundle),
    });
  },

  async restoreBackupArchive(input: {
    readonly fileBytes: ArrayBuffer;
    readonly isZip: boolean;
    readonly passphrase?: string | undefined;
    readonly scopes?: readonly BackupScope[] | undefined;
    readonly dryRun?: boolean | undefined;
  }): Promise<BackupRestoreResult> {
    if (input.isZip) {
      const qs = new URLSearchParams();
      if (input.dryRun) qs.set('dry_run', 'true');
      if (input.scopes && input.scopes.length > 0) qs.set('scopes', input.scopes.join(','));
      const queryStr = qs.toString() ? `?${qs.toString()}` : '';
      const res = await fetch(`/api/backup/restore${queryStr}`, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'content-type': 'application/zip',
          'x-ailora-client': 'web-pwa',
        },
        body: input.fileBytes,
      });
      const text = await res.text();
      const parsed = text ? (JSON.parse(text) as unknown) : {};
      if (!res.ok) {
        const errEnv = ApiErrorEnvelopeSchema.safeParse(parsed);
        if (errEnv.success) {
          throw new ApiRequestError(
            errEnv.data.error.code,
            errEnv.data.error.message,
            res.status,
            errEnv.data.error.retryable,
          );
        }
        throw new ApiRequestError('ERR_HTTP', `HTTP ${res.status}`, res.status, res.status >= 500);
      }
      return parsed as BackupRestoreResult;
    }

    let rawDecoded: unknown;
    try {
      rawDecoded = JSON.parse(new TextDecoder().decode(input.fileBytes));
    } catch {
      throw new ApiRequestError('ERR_VALIDATION', 'ERR_VALIDATION', 400);
    }
    if (!rawDecoded || typeof rawDecoded !== 'object' || Array.isArray(rawDecoded)) {
      throw new ApiRequestError('ERR_VALIDATION', 'ERR_VALIDATION', 400);
    }
    const decoded = rawDecoded as Record<string, unknown>;
    const isEncryptedEnvelope =
      decoded['format'] === 'ailora-enc-v1' ||
      (typeof decoded['envelope'] === 'object' && decoded['envelope'] !== null) ||
      (typeof decoded['cipher'] === 'string' && typeof decoded['ciphertext_b64'] === 'string');
    if (isEncryptedEnvelope) {
      const envelope =
        typeof decoded['envelope'] === 'object' && decoded['envelope'] !== null
          ? decoded['envelope']
          : decoded;
      return requestJson(`/api/backup/restore${input.dryRun ? '?dry_run=true' : ''}`, {
        method: 'POST',
        body: JSON.stringify({
          format: 'encrypted',
          envelope,
          ...(input.passphrase ? { passphrase: input.passphrase } : {}),
          ...(input.scopes ? { scopes: input.scopes } : {}),
          ...(input.dryRun ? { dry_run: true } : {}),
        }),
      });
    }
    return requestJson(`/api/backup/restore${input.dryRun ? '?dry_run=true' : ''}`, {
      method: 'POST',
      body: JSON.stringify({
        ...decoded,
        ...(input.scopes ? { scopes: input.scopes } : {}),
        ...(input.dryRun ? { dry_run: true } : {}),
      }),
    });
  },

  getSyncEvents(
    sinceSeq: number,
    options?: ApiRequestOptions,
  ): Promise<{ items: EventLogEntry[]; next_seq: number }> {
    return requestJson(
      `/api/sync/events?since_seq=${encodeURIComponent(String(sinceSeq))}`,
      withSignal(options),
    );
  },

  async getVoiceStatus(): Promise<VoiceStatusPayload> {
    return requestJson('/api/voice/status');
  },

  async patchVoiceConfig(patch: VoiceConfigPatch): Promise<{
    readonly ok: true;
    readonly config: VoiceConfig;
    readonly status: VoiceStatusPayload;
  }> {
    return requestJson('/api/voice/config', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  async startVoiceDownload(req: VoiceDownloadRequest = {}): Promise<{
    readonly ok: true;
    readonly started: boolean;
    readonly already_running: boolean;
    readonly status: VoiceStatusPayload;
  }> {
    return requestJson('/api/voice/download', {
      method: 'POST',
      body: JSON.stringify(req),
    });
  },

  async cancelVoiceDownload(): Promise<{
    readonly ok: true;
    readonly cancelled: boolean;
    readonly status: VoiceStatusPayload;
  }> {
    return requestJson('/api/voice/download', { method: 'DELETE' });
  },

  async unloadVoiceRuntime(): Promise<{
    readonly ok: true;
    readonly unloaded: boolean;
    readonly status: VoiceStatusPayload;
  }> {
    return requestJson('/api/voice/unload', { method: 'POST' });
  },

  getPushStatus(endpoint?: string, options?: ApiRequestOptions): Promise<PushStatusPayload> {
    const qs = endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : '';
    return requestJson(`/api/push/status${qs}`, withSignal(options));
  },

  subscribePush(input: PushSubscribeInput): Promise<PushSubscribeResult> {
    return requestJson('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  unsubscribePush(endpoint?: string): Promise<PushSubscribeResult> {
    return requestJson('/api/push/subscribe', {
      method: 'DELETE',
      ...(endpoint ? { body: JSON.stringify({ endpoint }) } : {}),
    });
  },

  sendTestPush(endpoint?: string): Promise<PushTestResult> {
    return requestJson('/api/push/test', {
      method: 'POST',
      body: JSON.stringify(endpoint ? { endpoint } : {}),
    });
  },

  async dispatchOutboxMutation(mutation: OutboxMutation): Promise<OutboxDispatchResult> {
    try {
      if (mutation.entity_type === 'message' && mutation.op === 'create') {
        const threadId = String(mutation.payload.thread_id ?? 'thread_main');
        const text = String(mutation.payload.text ?? '');
        const attachments = Array.isArray(mutation.payload.attachments)
          ? (mutation.payload.attachments as Array<{ readonly library_item_id: string }>)
          : undefined;
        const refs = Array.isArray(mutation.payload.refs)
          ? (mutation.payload.refs as readonly ComposerContextRef[])
          : undefined;
        const quote =
          mutation.payload.quote && typeof mutation.payload.quote === 'object'
            ? (mutation.payload.quote as MessageQuote)
            : undefined;
        await ailoraApi.postMessage(threadId, {
          text,
          ...(attachments && attachments.length > 0 ? { attachments } : {}),
          ...(refs && refs.length > 0 ? { refs } : {}),
          ...(quote ? { quote } : {}),
          client_mutation_id: mutation.client_mutation_id,
        });
        return { ok: true };
      }
      if (mutation.entity_type === 'card' && mutation.op === 'interact' && mutation.target_id) {
        await ailoraApi.decideApproval(mutation.target_id, {
          decision: mutation.payload.decision === 'denied' ? 'denied' : 'approved',
          scope: 'once',
        });
        return { ok: true };
      }
      return { ok: false, retryable: false, errorCode: 'ERR_UNSUPPORTED_MUTATION' };
    } catch (err) {
      if (
        err instanceof ApiRequestError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.status !== 408 &&
        err.status !== 429
      ) {
        return { ok: false, retryable: false, errorCode: err.code };
      }
      return {
        ok: false,
        retryable: true,
        errorCode: err instanceof ApiRequestError ? err.code : 'ERR_NETWORK',
      };
    }
  },
};
