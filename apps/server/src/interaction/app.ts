import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { createNodeWebSocket, type NodeWebSocket } from '@hono/node-ws';
import type { Logger } from 'pino';
import { z } from 'zod';
import {
  COLOR_TOKEN_KEYS,
  auditThemeContrast,
  getThemeColors,
  isThemeId,
  type ThemeColorTokens,
} from '@ailora/design-tokens';
import {
  AiloraError,
  ApprovalPreapprovalCreateSchema,
  BoardManifestSchema,
  BrowserActionRequestSchema,
  BrowserBridgeHelloSchema,
  BrowserProviderSchema,
  ConnectorPolicyUpsertSchema,
  CredentialHandleSchema,
  CursorPageQuerySchema,
  DeliveryIntentSchema,
  FocusModeSchema,
  McpOAuthStartSchema,
  formatApprovalDestinationLabel,
  MessageReceiptSchema,
  SteerBriefFieldsSchema,
  safeJsonParse,
  type McpOAuthStartResponse,
} from '@ailora/protocol';
import {
  BrowserSessionGrantStore,
  CheckpointStore,
  ConnectorPolicyStore,
  PreapprovalStore,
  enrichCheckpointRecordForDisplay,
  listActiveAuthorizations,
  loadApprovalPolicy,
  parsePaymentRequestJson,
  revokeAuthorization,
  projectApprovalActionSummary,
  rowToCheckpointRecord,
  type ApprovalGate,
  type ApprovalPolicyState,
} from '../approval/index.js';
import {
  appendAuditLog,
  appendEventLog,
  getBriefRevisionStatus,
  listBriefRevisions,
  parseAcceptanceCriteriaJson,
  withImmediateTx,
} from '../db/index.js';
import { resetCompatCutoverState } from './compat-cutover-migration.js';
import type { ThreadProgressCoordinator } from './progress.js';
import {
  ApiProtocolSchema,
  ModelStudioConfigSchema,
  ProvidersConfigV2Schema,
  ReasoningEffortSchema,
  inferModelCapabilities,
  synthesizeProvidersV2FromStudio,
  synthesizeStudioFromCatalog,
  type ModelGateway,
  type ProvidersConfigV2,
} from '../llm/index.js';
import {
  BUILT_IN_SOPS,
  RoutineScheduler,
  collectGoalSubtreeIds,
  createRoutineWithWatchGoal,
  deleteGoalTree,
  deriveGoalStatus,
  detachGoalFromRoutine,
  linkRoutineToGoal,
  nextEnabledRunAt,
  parseRoutineConfig,
  parseRunRecoveryState,
  projectRunFootprint,
  redoInterruptedRun,
  resumeInterruptedRun,
  resumePausedRun,
  reassignThreadOwnedGoalsAndRoutines,
  summarizeRouteMetrics,
  setGoalLifecycleStatus,
  updateRunBrief,
  type BrowserSessionManager,
  type RunStore,
} from '../orchestrator/index.js';
import {
  applyTrashReminderDecision,
  createTrashExpiryReminders,
  decidePersonalityProposal,
  getEntropyMetrics,
  getPersonalityProposal,
  getLatestLookCandidates,
  HandoffStore,
  loadCharacterState,
  readAlignmentDocument,
  renderAlignmentDocument,
  resolveEffectiveDailyLimit,
  resolveUserTimeZone,
  restoreDefaultCompanionAvatar,
  runNightlyHousekeeping,
  SkillSteward,
  updateCharacterState,
  listStewardJobs,
  withStewardJob,
  type AttentionGate,
  type IdentityAndMarkdownProjector,
  type IdentityDocKey,
  type MemorySteward,
} from '../steward/index.js';
import type { AuthAndPairingService, AuthenticatedSession } from './auth.js';
import {
  BACKUP_SCOPES,
  BackupScopeSchema,
  EncryptedBackupEnvelopeSchema,
  computeBackupPreview,
  decryptBackupEnvelope,
  encryptBackupBuffer,
  exportBackupZip,
  parseBackupScopeList,
  planAndRestoreBackup,
} from './backup.js';
import { createAiloraLogger } from './logger.js';
import { registerCheckpointRoutes } from './checkpoint-routes.js';
import { dismissExpiredApproval, reissueExpiredApproval } from './approval-lifecycle.js';
import {
  buildRangedFileResponse,
  guessMimeType,
  isBlockedFsPath,
  listSafeDirectory,
  readSafeFilePreview,
  resolveSafeDataPath,
  resolveUploadExt,
  writeLibraryFile,
} from './library-fs.js';
import { buildOfficeOrTextPreview } from './office-preview.js';
import type { MainTurnRouter } from './main-turn-router.js';
import type { RunControlFn } from './tools.js';
import type { RealtimeWsHub, WsSendSink } from './ws-hub.js';

export const SESSION_COOKIE_NAME = 'ailora_session';

function friendlyConnectorLabel(connector: string): string {
  const key = connector.trim().toLowerCase();
  const labels: Record<string, string> = {
    http: '网页',
    email: '邮件',
    browser: '浏览器',
    fs: '本地文件',
    file: '本地文件',
    sandbox: '命令',
    search: '搜索',
    github: 'GitHub',
    mcp: '外部工具',
  };
  return labels[key] ?? connector;
}

interface GoalRouteRow {
  readonly id: string;
  readonly kind: string;
  readonly parent_id: string | null;
  readonly title: string;
  readonly subtitle: string | null;
  readonly notes_md?: string | null | undefined;
  readonly status: string;
  readonly thread_id?: string | undefined;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RoutineRouteRow {
  readonly id: string;
  readonly title: string;
  readonly cron_expr: string;
  readonly sop_id: string | null;
  readonly config_json: string;
  readonly misfire_policy: string;
  readonly enabled: number;
  readonly next_run_at: string;
  readonly last_run_at: string | null;
  readonly last_status: string | null;
  readonly thread_id: string;
  readonly goal_id: string | null;
  readonly paused_by: string | null;
  readonly resume_enabled: number | null;
  readonly created_at: string;
}

interface GoalActivityDbRow {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly summary_md: string | null;
  readonly idempotency_key: string;
  readonly routine_id: string | null;
  readonly goal_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
  readonly routine_title: string | null;
  readonly routine_last_status: string | null;
}

interface GoalActivityView {
  readonly id: string;
  readonly run_id: string | null;
  readonly kind: 'run' | 'deliverable' | 'board' | 'event';
  readonly title: string;
  readonly summary: string;
  readonly status: string;
  readonly routine_id: string | null;
  readonly routine_title: string | null;
  readonly routine_last_status: string | null;
  readonly trigger_source: 'manual' | 'scheduled' | null;
  readonly output_kind?: string | null | undefined;
  readonly created_at: string;
  readonly updated_at: string;
}

export type GoalAttentionMarker = 'needs_action' | 'new_information' | 'none';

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
  readonly attention: GoalAttentionMarker;
  readonly provenance: {
    readonly source: 'run' | 'routine' | 'output' | 'goal' | 'attention' | 'handoff';
    readonly ref_id: string | null;
    readonly at: string | null;
  };
}

function loadGoalRoutines(db: DatabaseSync, goal: GoalRouteRow): RoutineRouteRow[] {
  return db
    .prepare(
      `SELECT * FROM routines
       WHERE goal_id = ?
       ORDER BY enabled DESC, created_at DESC`,
    )
    .all(goal.id) as unknown as RoutineRouteRow[];
}

function decorateRoutineRow(raw: RoutineRouteRow): Record<string, unknown> {
  const cfg = parseRoutineConfig(raw.config_json);
  return {
    ...raw,
    kind: cfg.kind,
    permission_mode: cfg.permission_mode,
    intent: cfg.intent,
    goal_id: raw.goal_id ?? null,
    paused_by: raw.paused_by ?? null,
    resume_enabled: raw.resume_enabled ?? null,
    closed_by_goal: raw.paused_by === 'goal_lifecycle',
  };
}

function loadGoalActivity(db: DatabaseSync, goal: GoalRouteRow, limit = 20): GoalActivityView[] {
  const rows = db
    .prepare(
      `SELECT runs.id, runs.title, runs.status,
              COALESCE(
                NULLIF(TRIM(sh.presentation_text), ''),
                runs.summary_md
              ) AS summary_md,
              runs.idempotency_key,
              runs.routine_id, runs.goal_id, runs.created_at, runs.updated_at,
              routines.title AS routine_title,
              routines.last_status AS routine_last_status
       FROM runs
       LEFT JOIN routines ON routines.id = runs.routine_id
       LEFT JOIN subagent_handoffs sh ON sh.run_id = runs.id
       WHERE runs.goal_id = ? AND runs.agent_role <> 'verifier'
       ORDER BY runs.created_at DESC
       LIMIT ?`,
    )
    .all(goal.id, limit) as unknown as GoalActivityDbRow[];
  const runActivity: GoalActivityView[] = rows.map((r) => ({
    id: r.id,
    run_id: r.id,
    kind: 'run' as const,
    title: r.title,
    summary: (typeof r.summary_md === 'string' ? r.summary_md.trim() : '') || r.title,
    status: r.status,
    routine_id: r.routine_id,
    routine_title: r.routine_title,
    routine_last_status: r.routine_last_status,
    trigger_source:
      r.idempotency_key.includes(':manual:') ||
      (!r.routine_id && !r.idempotency_key.startsWith('routine:'))
        ? 'manual'
        : 'scheduled',
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));

  // Outputs produced by goal runs (collection items and apps) are part of the unified timeline.
  const libraryOutputs = db
    .prepare(
      `SELECT li.id, li.title, li.artifact_kind, li.source_run_id, li.created_at,
              r.title AS run_title
       FROM library_items li
       JOIN runs r ON r.id = li.source_run_id
       WHERE r.goal_id = ? AND li.deleted_at IS NULL
         AND r.agent_role <> 'verifier'
       ORDER BY li.created_at DESC
       LIMIT ?`,
    )
    .all(goal.id, limit) as Array<{
    id: string;
    title: string;
    artifact_kind: string;
    source_run_id: string | null;
    created_at: string;
    run_title: string;
  }>;
  const boardOutputs = db
    .prepare(
      `SELECT b.id, b.title, b.kind, b.source_run_id, b.updated_at, r.title AS run_title
       FROM boards b
       JOIN runs r ON r.id = b.source_run_id
       WHERE r.goal_id = ? AND b.deleted_at IS NULL
         AND r.agent_role <> 'verifier'
       ORDER BY b.updated_at DESC
       LIMIT ?`,
    )
    .all(goal.id, limit) as Array<{
    id: string;
    title: string;
    kind: string;
    source_run_id: string | null;
    updated_at: string;
    run_title: string;
  }>;
  const outputActivity: GoalActivityView[] = [
    ...libraryOutputs.map((item) => ({
      id: `output:${item.id}`,
      run_id: item.source_run_id,
      kind: 'deliverable' as const,
      title: item.title,
      summary: item.run_title ? `来自「${item.run_title}」` : '交付成果',
      status: 'ready',
      routine_id: null,
      routine_title: null,
      routine_last_status: null,
      trigger_source: null,
      output_kind: item.artifact_kind,
      created_at: item.created_at,
      updated_at: item.created_at,
    })),
    ...boardOutputs.map((item) => ({
      id: `board:${item.id}`,
      run_id: item.source_run_id,
      kind: 'board' as const,
      title: item.title,
      summary: item.run_title ? `应用 · 来自「${item.run_title}」` : '应用',
      status: 'ready',
      routine_id: null,
      routine_title: null,
      routine_last_status: null,
      trigger_source: null,
      output_kind: item.kind,
      created_at: item.updated_at,
      updated_at: item.updated_at,
    })),
  ];
  return [...runActivity, ...outputActivity]
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, limit);
}

interface GoalAttentionRecord {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly surface_target: string;
  readonly suppressed_reason: string | null;
  readonly created_at: string;
}

interface GoalHandoffRecord {
  readonly id: string;
  readonly run_id: string;
  readonly summary_md: string;
  readonly status: string;
  readonly acceptance: string;
  readonly delivery_status: string;
  readonly decision: string;
  readonly created_at: string;
  readonly updated_at: string;
}

function describeGoalActivityEvent(
  entityType: string,
  eventType: string,
  payload: Record<string, unknown>,
  routineTitle: string | null,
): { readonly title: string; readonly summary: string } {
  if (entityType === 'goal') {
    if (Array.isArray(payload['deleted_goal_ids'])) {
      return { title: '目标已删除', summary: '目标及其子目标已删除，名下约定已一并删除。' };
    }
    if (payload['status'] === 'done') {
      return { title: '目标已完成', summary: '标记为已完成，关联约定已收起，恢复后会自动打开。' };
    }
    if (payload['status'] === 'archived') {
      return { title: '目标已归档', summary: '收进归档，关联约定已收起，恢复后会自动打开。' };
    }
    if (payload['status'] === 'active') {
      return { title: '目标恢复追踪', summary: '重新回到进行中的关注项，关联约定已恢复。' };
    }
    if (Array.isArray(payload['paused_routine_ids']) && payload['paused_routine_ids'].length > 0) {
      return { title: '关联约定已暂停', summary: '目标状态变化后自动暂停了关联约定。' };
    }
    if ('routine_id' in payload && payload['routine_id'] === null) {
      return { title: '约定已解除关联', summary: '约定不再归属于当前目标。' };
    }
    if (payload['routine_id']) {
      return { title: '关联约定已更新', summary: '目标与约定的关联发生了变化。' };
    }
    if (payload['parent_id']) {
      return { title: '新增子目标', summary: '给目标拆分了一项子目标。' };
    }
    if (eventType === 'goal.updated' && typeof payload['title'] === 'string') {
      return { title: '目标信息已更新', summary: String(payload['title']).slice(0, 120) };
    }
    return { title: '目标信息已更新', summary: '目标的标题、备注或关联信息发生了变化。' };
  }
  const label = routineTitle ? `约定「${routineTitle}」` : '约定';
  if (payload['enabled'] === false) {
    const reason = payload['paused_reason'];
    if (reason === 'goal_completed') {
      return { title: `${label}已收起`, summary: '目标完成后自动收起，恢复关注后会一起打开。' };
    }
    if (reason === 'goal_archived') {
      return { title: `${label}已收起`, summary: '目标归档后自动收起，恢复关注后会一起打开。' };
    }
    if (reason === 'goal_deleted') {
      return { title: `${label}已删除`, summary: '目标删除时一并删除。' };
    }
    return { title: `${label}已暂停`, summary: '已暂停自动运行。' };
  }
  if (payload['reopened_by_goal'] === true) {
    return payload['enabled'] === true
      ? { title: `${label}已恢复`, summary: '恢复关注后自动重新打开。' }
      : { title: `${label}已回到列表`, summary: '恢复关注后回到约定列表（保持手动暂停）。' };
  }
  if (payload['goal_id'] === null && 'goal_id' in payload) {
    return {
      title: `${label}已解除关联`,
      summary:
        payload['detached_from_goal'] === true && payload['enabled'] === true
          ? '不再随关注收起，已恢复运行。'
          : '不再归属于之前的目标。',
    };
  }
  if (payload['goal_id']) {
    return { title: `${label}已关联`, summary: '已绑定到当前目标。' };
  }
  if (payload['enabled'] === true) {
    return { title: `${label}已启用`, summary: '恢复自动运行。' };
  }
  return { title: `${label}已更新`, summary: '约定的计划或权限发生了变化。' };
}

function loadGoalEvents(db: DatabaseSync, goal: GoalRouteRow, limit = 20): GoalActivityView[] {
  const rows = db
    .prepare(
      `SELECT seq, event_type, entity_type, entity_id, payload_json, created_at
       FROM event_log
       WHERE (entity_type = 'goal' AND entity_id = ?)
          OR (entity_type = 'routine' AND (
               entity_id IN (SELECT id FROM routines WHERE goal_id = ?)
               OR (CASE WHEN json_valid(payload_json) = 1
                        THEN json_extract(payload_json, '$.goal_id') END) = ?
               OR (CASE WHEN json_valid(payload_json) = 1
                        THEN json_extract(payload_json, '$.previous_goal_id') END) = ?
             ))
       ORDER BY created_at DESC, seq DESC
       LIMIT ?`,
    )
    .all(goal.id, goal.id, goal.id, goal.id, limit) as Array<{
    seq: number;
    event_type: string;
    entity_type: string;
    entity_id: string;
    payload_json: string;
    created_at: string;
  }>;
  const routineIdsInEvents = [
    ...new Set(rows.filter((row) => row.entity_type === 'routine').map((row) => row.entity_id)),
  ];
  let routineTitles = new Map<string, string>();
  if (routineIdsInEvents.length > 0) {
    const titleRows = db
      .prepare(
        `SELECT id, title FROM routines WHERE id IN (${routineIdsInEvents.map(() => '?').join(',')})`,
      )
      .all(...routineIdsInEvents) as Array<{ id: string; title: string }>;
    routineTitles = new Map(titleRows.map((r) => [r.id, r.title]));
  }
  const events: GoalActivityView[] = [];
  for (const row of rows) {
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.payload_json) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
    // Initial creation/link bookkeeping at the goal's birth timestamp is already represented by
    // the goal header + linked-routines list; hiding it preserves the quiet first-run empty state
    // while real status/binding/pause events still appear in the unified timeline.
    const isInitialSetup =
      row.created_at === goal.created_at &&
      ((row.entity_type === 'goal' &&
        row.event_type === 'goal.updated' &&
        typeof payload['title'] === 'string' &&
        payload['status'] === undefined) ||
        (row.entity_type === 'goal' &&
          row.event_type === 'goal.updated' &&
          typeof payload['routine_id'] === 'string' &&
          Object.keys(payload).every((key) => key === 'goal_id' || key === 'routine_id')) ||
        (row.entity_type === 'routine' &&
          typeof payload['goal_id'] === 'string' &&
          payload['enabled'] === undefined &&
          payload['paused_reason'] === undefined));
    if (isInitialSetup) continue;
    const routineTitle =
      row.entity_type === 'routine' ? (routineTitles.get(row.entity_id) ?? null) : null;
    const described = describeGoalActivityEvent(
      row.entity_type,
      row.event_type,
      payload,
      routineTitle,
    );
    events.push({
      id: `event:${row.seq}`,
      run_id: null,
      kind: 'event' as const,
      title: described.title,
      summary: described.summary,
      status: 'completed',
      routine_id: row.entity_type === 'routine' ? row.entity_id : null,
      routine_title: routineTitle,
      routine_last_status: null,
      trigger_source: null,
      output_kind: row.event_type,
      created_at: row.created_at,
      updated_at: row.created_at,
    });
  }
  return events;
}

function deriveGoalCurrentState(
  goal: GoalRouteRow,
  routines: readonly RoutineRouteRow[],
  activity: readonly GoalActivityView[],
  derivedStatus: ReturnType<typeof deriveGoalStatus>,
  runtime: {
    readonly attention?: GoalAttentionRecord | null | undefined;
    readonly latestHandoff?: GoalHandoffRecord | null | undefined;
  } = {},
): GoalCurrentState {
  if (goal.status === 'done') {
    return {
      code: 'done',
      label_zh: '已完成',
      label_en: 'Finished',
      reason_zh: '目标已标记完成，关联约定已收起，恢复后会自动打开。',
      reason_en: 'Marked done; linked routines are closed and will reopen with the goal.',
      attention: 'none',
      provenance: { source: 'goal', ref_id: goal.id, at: goal.updated_at },
    };
  }
  if (goal.status === 'archived') {
    return {
      code: 'archived',
      label_zh: '已归档',
      label_en: 'Archived',
      reason_zh: '已收进归档，关联约定已收起，恢复后会自动打开。',
      reason_en: 'Archived; linked routines are closed and will reopen with the goal.',
      attention: 'none',
      provenance: { source: 'goal', ref_id: goal.id, at: goal.updated_at },
    };
  }
  // Only the most recent run determines the live state; an old failed/awaiting run must
  // not keep a goal flagged as needing action after a newer run completed.
  const latestRun = activity.find((item) => item.kind === 'run');
  if (latestRun?.status === 'awaiting_approval' || latestRun?.status === 'awaiting_user') {
    return {
      code: 'needs_action',
      label_zh: '等你点头',
      label_en: 'Waiting on you',
      reason_zh:
        latestRun.status === 'awaiting_user'
          ? '最近一次运行正等你确认。'
          : '最近一次运行停在授权确认上。',
      reason_en:
        latestRun.status === 'awaiting_user'
          ? 'The latest run is waiting for your decision.'
          : 'The latest run is waiting for your approval.',
      attention: 'needs_action',
      provenance: {
        source: 'run',
        ref_id: latestRun.run_id ?? latestRun.id,
        at: latestRun.updated_at,
      },
    };
  }
  if (latestRun?.status === 'failed') {
    return {
      code: 'needs_action',
      label_zh: '需要你留意',
      label_en: 'Needs attention',
      reason_zh: '最近一次运行没有走完，可以点开看看。',
      reason_en: 'The latest run did not finish; open it to review.',
      attention: 'needs_action',
      provenance: {
        source: 'run',
        ref_id: latestRun.run_id ?? latestRun.id,
        at: latestRun.updated_at,
      },
    };
  }
  if (latestRun?.status === 'running' || latestRun?.status === 'queued') {
    return {
      code: 'in_progress',
      label_zh: '进行中',
      label_en: 'In progress',
      reason_zh: '有一项运行正在进行。',
      reason_en: 'A run is currently in progress.',
      attention: 'none',
      provenance: {
        source: 'run',
        ref_id: latestRun.run_id ?? latestRun.id,
        at: latestRun.updated_at,
      },
    };
  }
  const attention = runtime.attention ?? null;
  if (attention) {
    const needsAction = attention.surface_target === 'capsule';
    return {
      code: needsAction ? 'needs_action' : 'new_information',
      label_zh: needsAction ? '等你留意' : '有新进展',
      label_en: needsAction ? 'Needs attention' : 'New update',
      reason_zh: `关注提醒：${attention.title.slice(0, 120)}`,
      reason_en: `Attention: ${attention.title.slice(0, 120)}`,
      attention: needsAction ? 'needs_action' : 'new_information',
      provenance: {
        source: 'attention',
        ref_id: attention.id,
        at: attention.created_at,
      },
    };
  }
  const latestHandoff = runtime.latestHandoff ?? null;
  const handoffSnippet = latestHandoff
    ? latestHandoff.summary_md.replace(/\s+/g, ' ').trim().slice(0, 140)
    : '';
  const nowMs = Date.now();
  const recentOutput = activity.find((item) => {
    if (item.kind === 'run' && item.status !== 'completed') return false;
    if (item.kind === 'event') return false;
    const timestamp = Date.parse(item.updated_at);
    return Number.isFinite(timestamp) && nowMs - timestamp <= 24 * 60 * 60 * 1000;
  });
  if (recentOutput) {
    const useHandoff = recentOutput.kind === 'run' && Boolean(latestHandoff && handoffSnippet);
    return {
      code: 'new_information',
      label_zh: '有新进展',
      label_en: 'New update',
      reason_zh:
        recentOutput.kind === 'run'
          ? useHandoff
            ? `最近一次结果：${handoffSnippet}`
            : `最近完成了一次运行：${recentOutput.title}`
          : `最近产出了新内容：${recentOutput.title}`,
      reason_en:
        recentOutput.kind === 'run'
          ? useHandoff
            ? `Latest result: ${handoffSnippet}`
            : `Recently completed: ${recentOutput.title}`
          : `New output available: ${recentOutput.title}`,
      attention: 'new_information',
      provenance:
        useHandoff && latestHandoff
          ? {
              source: 'handoff',
              ref_id: latestHandoff.id,
              at: latestHandoff.updated_at,
            }
          : {
              source: recentOutput.kind === 'run' ? 'run' : 'output',
              ref_id: recentOutput.run_id ?? recentOutput.id,
              at: recentOutput.updated_at,
            },
    };
  }
  if (derivedStatus === 'scheduled') {
    const nextRoutine = [...routines]
      .filter((r) => r.enabled === 1)
      .sort((a, b) => a.next_run_at.localeCompare(b.next_run_at))[0];
    return {
      code: 'scheduled',
      label_zh: '已排期',
      label_en: 'Scheduled',
      reason_zh: nextRoutine ? `下一次由「${nextRoutine.title}」按时运行。` : '已有约定按时运行。',
      reason_en: nextRoutine ? `Next run: ${nextRoutine.title}` : 'A routine is scheduled.',
      attention: 'none',
      provenance: {
        source: 'routine',
        ref_id: nextRoutine?.id ?? null,
        at: nextRoutine?.next_run_at ?? null,
      },
    };
  }
  if (derivedStatus === 'paused') {
    return {
      code: 'paused',
      label_zh: '已暂停',
      label_en: 'Paused',
      reason_zh: '关联约定目前暂停，不会自动运行。',
      reason_en: 'Linked routines are paused.',
      attention: 'none',
      provenance: {
        source: 'routine',
        ref_id: routines[0]?.id ?? null,
        at: routines[0]?.last_run_at ?? null,
      },
    };
  }
  return {
    code: 'idle',
    label_zh: '静待中',
    label_en: 'Quiet',
    reason_zh:
      latestHandoff && handoffSnippet
        ? `最近一次结果：${handoffSnippet}`
        : '暂时没有待办或新的运行。',
    reason_en:
      latestHandoff && handoffSnippet
        ? `Latest result: ${handoffSnippet}`
        : 'Nothing pending or running right now.',
    attention: 'none',
    provenance: latestHandoff
      ? { source: 'handoff', ref_id: latestHandoff.id, at: latestHandoff.updated_at }
      : { source: 'goal', ref_id: goal.id, at: goal.updated_at },
  };
}

function buildGoalRuntimeSummary(
  db: DatabaseSync,
  goal: GoalRouteRow,
  routines: readonly RoutineRouteRow[],
  activity: readonly GoalActivityView[],
): {
  readonly derived_status: ReturnType<typeof deriveGoalStatus>;
  readonly next_run_at: string | null;
  readonly routine_count: number;
  readonly active_routine_count: number;
  readonly last_activity_at: string | null;
  readonly current_state: GoalCurrentState;
  readonly evaluated_at: string;
} {
  const activeCount = routines.filter((r) => r.enabled === 1).length;
  const derivedStatus = deriveGoalStatus({
    goalStatus: goal.status,
    routines,
    runs: activity,
  });
  const runIds = activity
    .filter((item) => item.kind === 'run' && item.run_id)
    .map((item) => item.run_id!);
  const nowIso = new Date().toISOString();
  let attention: GoalAttentionRecord | null = null;
  let latestHandoff: GoalHandoffRecord | null = null;
  if (runIds.length > 0) {
    const placeholders = runIds.map(() => '?').join(',');
    attention =
      (db
        .prepare(
          `SELECT id, kind, title, surface_target, suppressed_reason, created_at
           FROM attention_queue
           WHERE resolved_at IS NULL
             AND ref_id IN (${placeholders})
             AND surface_target IN ('capsule', 'goals')
             AND (expires_at IS NULL OR expires_at > ?)
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(...runIds, nowIso) as GoalAttentionRecord | undefined) ?? null;
    latestHandoff =
      (db
        .prepare(
          `SELECT handoff_id AS id, run_id, presentation_text AS summary_md,
                  envelope_status AS status, acceptance, delivery_status, decision,
                  created_at, updated_at
           FROM subagent_handoffs
           WHERE run_id IN (${placeholders})
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(...runIds) as GoalHandoffRecord | undefined) ?? null;
  }
  const currentState = deriveGoalCurrentState(goal, routines, activity, derivedStatus, {
    attention,
    latestHandoff,
  });
  return {
    derived_status: derivedStatus,
    next_run_at: nextEnabledRunAt(routines),
    routine_count: routines.length,
    active_routine_count: activeCount,
    last_activity_at: activity[0]?.updated_at ?? null,
    current_state: currentState,
    evaluated_at: nowIso,
  };
}

export type HonoEnv = {
  Variables: {
    session: AuthenticatedSession;
    traceId: string;
  };
};

export interface CreateInteractionAppDeps {
  readonly db: DatabaseSync;
  readonly auth: AuthAndPairingService;
  readonly wsHub: RealtimeWsHub;
  readonly router: MainTurnRouter;
  readonly runStore: RunStore;
  readonly approvalGate: ApprovalGate;
  readonly steward: MemorySteward;
  readonly projector: IdentityAndMarkdownProjector;
  readonly attentionGate: AttentionGate;
  readonly gateway: ModelGateway;
  readonly logger?: Logger | undefined;
  readonly secureCookies?: boolean | undefined;
  readonly allowedOrigins?: readonly string[] | undefined;
  readonly dataDir?: string | undefined;
  readonly staticDir?: string | undefined;
  readonly scheduler?: RoutineScheduler | undefined;
  readonly browserSessionManager?: BrowserSessionManager | undefined;
  readonly connectorPolicy?: ConnectorPolicyStore | undefined;
  readonly preapprovalStore?: PreapprovalStore | undefined;
  readonly sandboxReady?: boolean | undefined;
  readonly onDrain?: (() => void) | undefined;
  readonly mcpInspect?:
    | ((serverId: string) => Promise<{
        readonly server_id: string;
        readonly name: string;
        readonly tools: ReadonlyArray<{
          readonly name: string;
          readonly description?: string | undefined;
          readonly risk_tier: string;
        }>;
      }>)
    | undefined;
  readonly mcpOAuthStart?:
    ((serverId: string, redirectUri: string) => Promise<McpOAuthStartResponse>) | undefined;
  readonly mcpOAuthComplete?:
    | ((
        serverId: string,
        input: { readonly state: string; readonly code: string },
      ) => Promise<{
        readonly ok: true;
        readonly server_id: string;
        readonly token_handle: string;
        readonly expires_in: number | null;
      }>)
    | undefined;
  readonly onRunSpawned?: (() => void) | undefined;
  readonly runControl?: RunControlFn | undefined;
  /** Returns the server-resolved vault master key for lazy unlock; never generates a new key. */
  readonly ensureVaultMasterKey?: (() => string) | undefined;
  readonly onApprovalDecided?: ((approval: { readonly status: string }) => void) | undefined;
  readonly onRunResumed?: (() => void) | undefined;
  readonly onHeartbeatSettingsChanged?: (() => void) | undefined;
  readonly progress?: ThreadProgressCoordinator | undefined;
}

const ApprovalDecideRouteSchema = z
  .object({
    decision: z.enum(['approve', 'deny', 'approved', 'denied']),
    scope: z.enum(['once', 'run', 'always']).optional(),
    decided_by_device_id: z.string().min(1).max(128).optional(),
    biometric_verified: z.boolean().optional(),
    remember_for_routine: z.boolean().optional(),
    remember_scope: z.boolean().optional(),
    remember_browser_session: z.boolean().optional(),
  })
  .strict();

const RoutineSetupDecideSchema = z
  .object({
    decision: z.enum(['allow_auto', 'ask_first', 'cancel']),
  })
  .strict();

const RoutineSetupParamsSchema = z
  .object({
    title: z.string().min(1).max(120),
    cron_expr: z.string().min(1).max(64),
    sop_id: z.string().min(1).max(120).nullable(),
    intent: z.string().min(1).max(4000),
    goal_id: z.string().min(1).max(128).nullable(),
    time_zone: z.string().min(1).max(80),
    one_shot: z.boolean(),
    track_in_watch: z.boolean().optional(),
    goal_title: z.string().min(1).max(160).nullable().optional(),
    goal_subtitle: z.string().max(300).nullable().optional(),
    next_run_at: z.string().datetime({ offset: true }).optional(),
    remind_at: z.string().datetime({ offset: true }).optional(),
  })
  .strict();

const InviteCreateSchema = z
  .object({
    ttl_seconds: z.number().int().min(30).max(300).optional(),
  })
  .strict();

const InviteRedeemSchema = z
  .object({
    invite_id: z.string().min(1),
    one_time_secret: z.string().min(1),
    client_x25519_pub: z.string().optional(),
    device_name: z.string().min(1).max(80).default('Paired Device'),
    platform: z.enum(['web', 'pwa', 'ios', 'android', 'desktop', 'cli']).default('web'),
    web_cookie: z.boolean().optional(),
  })
  .strict();

const FocusUpdateSchema = z
  .object({
    focus_mode: FocusModeSchema,
  })
  .strict();

const CreateThreadSchema = z
  .object({
    title: z.string().min(1).max(120).optional().default('新支线'),
    parent_thread_id: z.string().min(1).optional(),
    parent_message_id: z.string().min(1).optional(),
  })
  .strict();

const ComposerContextRefSchema = z
  .object({
    id: z.string().min(1).max(128),
    kind: z.enum(['library', 'board', 'goal', 'commitment', 'file', 'snippet', 'link']),
    title: z.string().min(1).max(200),
    subtitle: z.string().max(240).optional(),
    content: z.string().max(32_000).optional(),
    url: z.string().max(2048).optional(),
    library_item_id: z.string().max(128).optional(),
    board_id: z.string().max(128).optional(),
    path: z.string().max(400).optional(),
  })
  .strict();

const PostMessageSchema = z
  .object({
    text: z.string().max(32_000).default(''),
    attachments: z
      .array(z.object({ library_item_id: z.string().min(1).max(128) }).strict())
      .max(8)
      .optional(),
    refs: z.array(ComposerContextRefSchema).max(12).optional(),
    quote: z
      .object({
        message_id: z.string().min(1).max(128).optional(),
        role: z.enum(['user', 'ailora']),
        excerpt: z.string().min(1).max(4000),
      })
      .strict()
      .optional(),
    client_mutation_id: z.string().min(8).max(128).optional(),
    force_durable_run: z.boolean().optional(),
    delivery_intent: DeliveryIntentSchema.optional(),
  })
  .strict();

const SparkCreateSchema = z
  .object({
    content: z.string().min(1).max(2000),
    source_thread_id: z.string().optional(),
    source_message_id: z.string().optional(),
  })
  .strict();

const SparkPatchSchema = z
  .object({
    status: z.enum(['captured', 'triaged', 'promoted_goal', 'archived']),
    linked_goal_id: z.string().nullable().optional(),
  })
  .strict();

const IdentityPutSchema = z
  .object({
    content_md: z.string().min(1).max(64_000),
  })
  .strict();

const IdentityProposalDecisionSchema = z
  .object({
    decision: z.enum(['approve', 'reject']),
  })
  .strict();

const CardResolveSchema = z
  .object({
    selected_value: z.string().max(500).optional(),
    selected_label: z.string().max(500).optional(),
    answers: z.record(z.string(), z.unknown()).optional(),
    status: z.enum(['approved', 'denied', 'answered']).default('answered'),
  })
  .strict();

const SettingsPatchSchema = z
  .object({
    focus_mode: FocusModeSchema.optional(),
    locale: z.enum(['zh-CN', 'en-US']).optional(),
    timezone: z.string().min(1).max(64).optional(),
    memory_paused: z.boolean().optional(),
    theme_id: z.string().optional(),
    custom_palette: z.record(z.string()).optional(),
    font_scale: z.enum(['small', 'compact', 'comfortable', 'large', 'xlarge']).optional(),
    quiet_hours_enabled: z.boolean().optional(),
    quiet_hours_start: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .optional(),
    quiet_hours_end: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .optional(),
    proactive_reminders_enabled: z.boolean().optional(),
    max_proactive_per_day: z.number().int().min(0).max(999).optional(),
    heartbeat_enabled: z.boolean().optional(),
    heartbeat_checks_per_day: z.number().int().min(1).max(4).optional(),
    auto_approve_personality_edits: z.boolean().optional(),
  })
  .strict();

const ApprovalPolicyPatchSchema = z
  .object({
    web_fetch: z.enum(['auto', 'ask']).optional(),
    external_message: z.literal('always_ask').optional(),
    payment_and_delete: z.literal('always_once').optional(),
  })
  .strict();

const BoardCreateSchema = BoardManifestSchema.extend({
  sort_order: z.number().int().optional(),
});

const BoardPatchSchema = z
  .object({
    title: z.string().min(1).max(48).optional(),
    icon: z.string().min(1).max(32).optional(),
    pinned_to_rail: z.boolean().optional(),
    sort_order: z.number().int().optional(),
    archived_to_home_at: z.string().datetime({ offset: true }).nullable().optional(),
    state: z.record(z.unknown()).optional(),
    state_replace: z.boolean().optional(),
    delete_keys: z.array(z.string().min(1).max(200)).max(100).optional(),
  })
  .strict();

const GoalCreateSchema = z
  .object({
    title: z.string().min(1).max(160),
    subtitle: z.string().max(400).nullable().optional(),
    kind: z.enum(['tracker', 'goal']).default('goal'),
    parent_id: z.string().min(1).nullable().optional(),
    thread_id: z.string().min(1).max(128).optional(),
  })
  .strict();

const GoalPatchSchema = z
  .object({
    title: z.string().min(1).max(160).optional(),
    subtitle: z.string().max(400).nullable().optional(),
    notes_md: z.string().max(32_000).nullable().optional(),
    kind: z.enum(['tracker', 'goal']).optional(),
    status: z.enum(['active', 'done', 'archived']).optional(),
  })
  .strict();

const QuickModelSetupSchema = z
  .object({
    provider: z.enum(['openai', 'anthropic', 'google', 'openai_compatible']),
    api_key: z.string().max(2048).optional(),
    model_id: z.string().min(1).max(160),
    base_url: z.string().max(512).optional(),
    allow_private_host: z.boolean().optional(),
    api_protocol: ApiProtocolSchema.optional(),
    reasoning_effort: ReasoningEffortSchema.optional(),
  })
  .strict();

const ModelConfigSaveSchema = z
  .object({
    providers_v2: ProvidersConfigV2Schema.optional(),
    /** Deprecated compatibility input: converted to canonical providers_v2 before persistence. */
    studio: ModelStudioConfigSchema.optional(),
    inline_secrets: z.record(z.string(), z.string().max(2048)).optional(),
  })
  .strict()
  .refine((val) => (val.providers_v2 !== undefined) !== (val.studio !== undefined), {
    message: 'Provide exactly one of providers_v2 or legacy studio',
  });

const TestModelRequestSchema = z
  .object({
    profile_id: z.string().min(1).max(64).optional(),
    provider: z.enum(['openai', 'anthropic', 'google', 'openai_compatible']).optional(),
    api_protocol: ApiProtocolSchema.optional(),
    model_id: z.string().min(1).max(160).optional(),
    credential_handle: CredentialHandleSchema.optional(),
    api_key: z.string().max(2048).optional(),
    base_url: z.string().max(512).optional(),
    allow_private_host: z.boolean().optional(),
    reasoning_effort: ReasoningEffortSchema.optional(),
  })
  .strict();

const UiPrefsSchema = z
  .object({
    font_scale: z
      .enum(['small', 'compact', 'comfortable', 'large', 'xlarge'])
      .default('comfortable'),
    quiet_hours_enabled: z.boolean().default(true),
    quiet_hours_start: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .default('23:00'),
    quiet_hours_end: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .default('07:30'),
    proactive_reminders_enabled: z.boolean().default(true),
    max_proactive_per_day: z.number().int().min(0).max(999).default(3),
    heartbeat_enabled: z.boolean().default(true),
    heartbeat_checks_per_day: z.number().int().min(1).max(4).default(3),
    auto_approve_personality_edits: z.boolean().default(true),
  })
  .strict();

const PersonalVaultCreateSchema = z
  .object({
    name: z.string().min(1).max(80),
    site_url: z.string().max(300).optional(),
    username: z.string().max(160).optional(),
    secret: z.string().min(1).max(2048),
    notes: z.string().max(500).optional(),
  })
  .strict();

const PersonalVaultUpdateSchema = z
  .object({
    name: z.string().min(1).max(80).optional(),
    site_url: z.string().max(300).optional(),
    username: z.string().max(160).optional(),
    secret: z.string().min(1).max(2048).optional(),
    notes: z.string().max(500).nullable().optional(),
  })
  .strict();

const RollbackBodySchema = z
  .object({
    claim_id: z.string().min(1),
    target_version: z.number().int().positive(),
    reason: z.string().max(240).optional(),
  })
  .strict();

const LibraryBulkBodySchema = z
  .object({
    action: z.enum(['trash', 'restore', 'permanent_delete']),
    board_ids: z.array(z.string().min(1).max(128)).max(100).optional(),
    library_item_ids: z.array(z.string().min(1).max(128)).max(100).optional(),
  })
  .strict()
  .refine((val) => (val.board_ids?.length ?? 0) + (val.library_item_ids?.length ?? 0) > 0, {
    message: 'Select at least one Collection item or app',
  });

async function parseJsonRequest<S extends z.ZodTypeAny>(
  c: { req: { text(): Promise<string> } },
  schema: S,
): Promise<z.output<S>> {
  const raw = await c.req.text();
  const parsed = safeJsonParse<unknown>(raw || '{}');
  const validated = schema.safeParse(parsed);
  if (!validated.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid request payload', {
      details: { issues: validated.error.issues },
    });
  }
  return validated.data;
}

function getBearerToken(authHeader: string | undefined): string | undefined {
  if (!authHeader) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim();
}

function countActiveDevices(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM devices WHERE revoked_at IS NULL').get() as {
    cnt: number;
  };
  return row.cnt;
}

/**
 * Builds the Interaction Plane Hono HTTP & WebSocket application (`docs/03` Section 3).
 */
function startOfLocalDayIso(nowMs: number, timeZone: string): string {
  try {
    const dateParts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(nowMs));
    const [yearStr, monthStr, dayStr] = dateParts.split('-');
    const year = Number.parseInt(yearStr ?? '', 10);
    const month = Number.parseInt(monthStr ?? '', 10);
    const day = Number.parseInt(dayStr ?? '', 10);
    if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) {
      return `${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`;
    }
    const offsetFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const offsetAt = (utcMs: number): number => {
      const parts = offsetFormatter.formatToParts(new Date(utcMs));
      const pick = (type: string) =>
        Number.parseInt(parts.find((part) => part.type === type)?.value ?? '0', 10);
      const asUtc = Date.UTC(
        pick('year'),
        pick('month') - 1,
        pick('day'),
        pick('hour'),
        pick('minute'),
        pick('second'),
      );
      return asUtc - Math.floor(utcMs / 1000) * 1000;
    };
    let guess = Date.UTC(year, month - 1, day, 0, 0, 0);
    guess -= offsetAt(guess);
    guess -= offsetAt(guess);
    return new Date(guess).toISOString();
  } catch {
    return `${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`;
  }
}

export function createInteractionApp(deps: CreateInteractionAppDeps): {
  readonly app: Hono<HonoEnv>;
  readonly injectWebSocket: NodeWebSocket['injectWebSocket'];
} {
  const logger = deps.logger ?? createAiloraLogger({ level: 'silent' });
  const workspaceDataDir = deps.dataDir
    ? resolve(deps.dataDir)
    : mkdtempSync(join(tmpdir(), 'ailora-app-data-'));
  mkdirSync(workspaceDataDir, { recursive: true });
  const connectorPolicy = deps.connectorPolicy ?? new ConnectorPolicyStore(deps.db);
  const preapprovalStore = deps.preapprovalStore ?? new PreapprovalStore(deps.db);
  let draining = false;
  deps.router.setRuntimeContext({ dataDir: workspaceDataDir, projector: deps.projector });
  const app = new Hono<HonoEnv>();
  const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });

  app.use('*', async (c, next) => {
    const traceId = c.req.header('x-trace-id') ?? `tr_${randomUUID()}`;
    c.set('traceId', traceId);
    const start = performance.now();
    await next();
    const resHeaders = c.res.headers;
    resHeaders.set('X-Content-Type-Options', 'nosniff');
    resHeaders.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    resHeaders.set('Permissions-Policy', 'camera=(), geolocation=(), microphone=()');
    resHeaders.set('X-Frame-Options', 'DENY');
    resHeaders.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    logger.info({
      trace_id: traceId,
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      duration_ms: Math.max(0, Math.round(performance.now() - start)),
    });
  });

  app.onError((err, c) => {
    const traceId = c.get('traceId') ?? `tr_${randomUUID()}`;
    if (err instanceof AiloraError) {
      return c.json(err.toEnvelope(traceId), err.httpStatus as 400);
    }
    logger.error({ trace_id: traceId, err }, 'Unhandled interaction gateway error');
    const wrapped = new AiloraError(
      'ERR_INTERNAL',
      err instanceof Error ? err.message : 'Internal server error',
      { traceId },
    );
    return c.json(wrapped.toEnvelope(traceId), 500);
  });

  // Public healthz liveness check
  app.get('/healthz', (c) => {
    const activeRuns = deps.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user')",
      )
      .get() as { cnt: number };
    const walRow = deps.db.prepare('PRAGMA journal_mode').get() as
      { journal_mode?: string } | undefined;
    return c.json({
      ok: true,
      brain: 'ok',
      journal_mode: walRow?.journal_mode ?? 'unknown',
      active_runs: activeRuns.cnt,
    });
  });

  // Unauthenticated session state probe (prevents noisy Day-0 401 bursts before pairing)
  app.get('/api/auth/session', (c) => {
    const canBootstrap = countActiveDevices(deps.db) === 0;
    const bearerToken = getBearerToken(c.req.header('authorization'));
    const cookieSessionToken = getCookie(c, SESSION_COOKIE_NAME);
    if (!bearerToken && !cookieSessionToken) {
      return c.json({ paired: false, can_bootstrap: canBootstrap });
    }
    try {
      const session = deps.auth.authenticateHttp({
        method: 'GET',
        bearerToken,
        cookieSessionToken,
        originHeader: c.req.header('origin'),
        hostHeader: c.req.header('host'),
        allowedOrigins: deps.allowedOrigins,
      });
      return c.json({
        paired: true,
        can_bootstrap: false,
        device_id: session.deviceId,
        platform: session.platform,
      });
    } catch {
      return c.json({ paired: false, can_bootstrap: canBootstrap });
    }
  });

  // Pairing invites: bootstrap open only if 0 devices exist, otherwise require authenticated device
  app.post('/api/pairing/invites', async (c) => {
    const activeCount = countActiveDevices(deps.db);
    if (activeCount > 0) {
      deps.auth.authenticateHttp({
        method: c.req.method,
        bearerToken: getBearerToken(c.req.header('authorization')),
        cookieSessionToken: getCookie(c, SESSION_COOKIE_NAME),
        originHeader: c.req.header('origin'),
        hostHeader: c.req.header('host'),
        allowedOrigins: deps.allowedOrigins,
      });
    }
    const body = await parseJsonRequest(c, InviteCreateSchema);
    const invite = deps.auth.createPairingInvite({ ttlSeconds: body.ttl_seconds });
    return c.json(invite, 201);
  });

  app.post('/api/pairing/redeem', async (c) => {
    const body = await parseJsonRequest(c, InviteRedeemSchema);
    const clientIp = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? '127.0.0.1';
    const platform = body.platform ?? 'web';
    const redeemed = deps.auth.redeemPairingInvite({
      inviteId: body.invite_id,
      oneTimeSecret: body.one_time_secret,
      clientX25519Pub: body.client_x25519_pub,
      deviceName: body.device_name ?? 'Paired Device',
      platform,
      clientIp,
      userAgent: c.req.header('user-agent'),
      createWebSession: body.web_cookie ?? (platform === 'web' || platform === 'pwa'),
    });

    if (redeemed.sessionToken) {
      setCookie(c, SESSION_COOKIE_NAME, redeemed.sessionToken, {
        httpOnly: true,
        sameSite: 'Strict',
        secure: deps.secureCookies ?? false,
        path: '/',
        maxAge: 30 * 24 * 60 * 60,
      });
      return c.json({
        device_id: redeemed.deviceId,
        sas_code: redeemed.sasCode,
        auth_mode: 'cookie',
      });
    }

    return c.json({
      device_id: redeemed.deviceId,
      sas_code: redeemed.sasCode,
      device_token: redeemed.deviceToken,
      auth_mode: 'bearer',
    });
  });

  // All remaining /api/* endpoints require valid Bearer or HttpOnly Session Cookie
  app.use('/api/*', async (c, next) => {
    const session = deps.auth.authenticateHttp({
      method: c.req.method,
      bearerToken: getBearerToken(c.req.header('authorization')),
      cookieSessionToken: getCookie(c, SESSION_COOKIE_NAME),
      originHeader: c.req.header('origin'),
      hostHeader: c.req.header('host'),
      allowedOrigins: deps.allowedOrigins,
    });
    c.set('session', session);
    if (
      draining &&
      c.req.method !== 'GET' &&
      c.req.method !== 'HEAD' &&
      c.req.path !== '/api/system/resume' &&
      c.req.path !== '/api/system/drain'
    ) {
      const err = new AiloraError(
        'ERR_CONFLICT',
        'Ailora is draining; no new work is being accepted',
        { httpStatus: 503, retryable: false },
      );
      return c.json(err.toEnvelope(c.get('traceId') ?? `tr_${randomUUID()}`), 503);
    }
    await next();
  });

  app.post('/api/ws-ticket', (c) => {
    const ticket = deps.auth.mintWsTicket(c.get('session'));
    return c.json(ticket);
  });

  app.get('/api/devices', (c) => c.json({ items: deps.auth.listDevices() }));

  app.delete('/api/devices/:id', (c) => {
    const revoked = deps.auth.revokeDevice(c.req.param('id'));
    if (!revoked) {
      throw new AiloraError('ERR_NOT_FOUND', `Device "${c.req.param('id')}" not found`);
    }
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true });
  });

  app.get('/api/attention/capsule', (c) => {
    const state = deps.db
      .prepare(
        'SELECT focus_mode, interruption_budget_daily, interrupts_today FROM user_state WHERE id = 1',
      )
      .get() as
      | {
          focus_mode: string;
          interruption_budget_daily: number;
          interrupts_today: number;
        }
      | undefined;
    const pendingApprovals = deps.db
      .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at DESC LIMIT 20")
      .all();
    const sparksCount = deps.db
      .prepare("SELECT COUNT(*) AS cnt FROM sparks WHERE status = 'captured'")
      .get() as { cnt: number };
    const effectiveDailyLimit = resolveEffectiveDailyLimit(deps.db, {
      ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
    });

    // Rows tied to a request card/reminder are already rendered in the 请示 ledger; keep a
    // single surface instead of duplicating them as non-interactive capsule/digest bullets.
    const withoutCardBacked = (items: ReturnType<typeof deps.attentionGate.getCapsuleItems>) =>
      items.filter(
        (item) =>
          !(
            typeof item.dedupe_key === 'string' &&
            (item.dedupe_key.startsWith('worker_card:') ||
              item.dedupe_key.startsWith('trash_reminder:'))
          ),
      );
    return c.json({
      user_state: state ? { ...state, interruption_budget_daily: effectiveDailyLimit } : state,
      capsule_items: withoutCardBacked(deps.attentionGate.getCapsuleItems()),
      digest_items: withoutCardBacked(deps.attentionGate.getDigestItems()),
      look_candidates: getLatestLookCandidates(deps.db),
      pending_approvals: pendingApprovals,
      unreviewed_sparks_count: sparksCount.cnt,
    });
  });

  app.get('/api/attention/digest', (c) => {
    const items = deps.attentionGate
      .getDigestItems()
      .filter(
        (item) =>
          !(
            typeof item.dedupe_key === 'string' &&
            (item.dedupe_key.startsWith('worker_card:') ||
              item.dedupe_key.startsWith('trash_reminder:'))
          ),
      );
    return c.json({
      items,
      generated_at: new Date().toISOString(),
      delivery_note: 'Non-urgent updates wait here until you open the panel; they never push.',
    });
  });

  app.get('/api/attention/look-candidates', (c) => {
    return c.json({ latest: getLatestLookCandidates(deps.db) });
  });

  app.patch('/api/focus-mode', async (c) => {
    const body = await parseJsonRequest(c, FocusUpdateSchema);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare('UPDATE user_state SET focus_mode = ?, updated_at = ? WHERE id = 1')
        .run(body.focus_mode, nowIso);
      appendEventLog(deps.db, {
        eventType: 'focus.updated',
        entityType: 'user_state',
        entityId: '1',
        payload: { focus_mode: body.focus_mode },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ focus_mode: body.focus_mode, updated_at: nowIso });
  });

  app.get('/api/threads', (c) => {
    const includeArchived = c.req.query('include_archived') === '1';
    const sql = includeArchived
      ? `SELECT * FROM threads
         ORDER BY CASE kind WHEN 'main' THEN 0 ELSE 1 END, (archived_at IS NOT NULL) ASC, pinned DESC, updated_at DESC`
      : `SELECT * FROM threads
         WHERE archived_at IS NULL
         ORDER BY CASE kind WHEN 'main' THEN 0 ELSE 1 END, pinned DESC, updated_at DESC`;
    const rows = deps.db.prepare(sql).all();
    return c.json({ items: rows });
  });

  app.post('/api/threads', async (c) => {
    const body = await parseJsonRequest(c, CreateThreadSchema);
    const id = `thr_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO threads (
             id, kind, title, parent_thread_id, parent_message_id, pinned, created_at, updated_at
           ) VALUES (?, 'branch', ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          id,
          body.title,
          body.parent_thread_id ?? 'thread_main',
          body.parent_message_id ?? null,
          nowIso,
          nowIso,
        );
    });
    const row = deps.db.prepare('SELECT * FROM threads WHERE id = ?').get(id);
    return c.json(row, 201);
  });

  app.patch('/api/threads/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(
      c,
      z
        .object({
          title: z.string().min(1).max(120).optional(),
          pinned: z.boolean().optional(),
          archived: z.boolean().optional(),
        })
        .strict(),
    );
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const existing = deps.db.prepare('SELECT id, kind FROM threads WHERE id = ?').get(id) as
        { id: string; kind: string } | undefined;
      if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Thread "${id}" not found`);
      if (body.archived !== undefined && existing.kind === 'main') {
        throw new AiloraError('ERR_CONFLICT', 'Main companion thread cannot be archived');
      }
      if (body.title !== undefined) {
        deps.db
          .prepare('UPDATE threads SET title = ?, updated_at = ? WHERE id = ?')
          .run(body.title, nowIso, id);
      }
      if (body.pinned !== undefined) {
        deps.db
          .prepare('UPDATE threads SET pinned = ?, updated_at = ? WHERE id = ?')
          .run(body.pinned ? 1 : 0, nowIso, id);
      }
      if (body.archived !== undefined) {
        deps.db
          .prepare('UPDATE threads SET archived_at = ?, updated_at = ? WHERE id = ?')
          .run(body.archived ? nowIso : null, nowIso, id);
      }
    });
    return c.json(deps.db.prepare('SELECT * FROM threads WHERE id = ?').get(id));
  });

  app.delete('/api/threads/:id', (c) => {
    const id = c.req.param('id');
    const row = deps.db.prepare('SELECT kind FROM threads WHERE id = ?').get(id) as
      { kind: string } | undefined;
    if (!row) throw new AiloraError('ERR_NOT_FOUND', `Thread "${id}" not found`);
    if (row.kind === 'main') {
      throw new AiloraError('ERR_CONFLICT', 'Main companion thread cannot be deleted');
    }
    withImmediateTx(deps.db, () => {
      const nowIso = new Date().toISOString();
      // Thread-scoped Watch goals/routines have no DB FK to threads; move them to the main
      // companion thread before deleting the branch so scheduler ticks never spawn runs against
      // a deleted thread_id (which would fail the runs.thread_id FK and throw).
      reassignThreadOwnedGoalsAndRoutines(deps.db, {
        fromThreadId: id,
        toThreadId: 'thread_main',
        nowIso,
      });
      const orphanCards = deps.db
        .prepare(
          `SELECT c.id, c.message_id, c.run_id, c.title, m.content_json
           FROM interaction_cards c
           LEFT JOIN messages m ON m.id = c.message_id
           WHERE c.thread_id = ? AND c.status = 'pending'`,
        )
        .all(id) as Array<{
        id: string;
        message_id: string;
        run_id: string | null;
        title: string;
        content_json: string | null;
      }>;
      const orphanApprovals = deps.db
        .prepare(
          `SELECT a.id, a.card_message_id
           FROM approvals a
           JOIN runs r ON r.id = a.run_id
           WHERE r.thread_id = ? AND a.status = 'pending'`,
        )
        .all(id) as Array<{ id: string; card_message_id: string }>;

      deps.db
        .prepare(
          "UPDATE interaction_cards SET status = 'dismissed', resolved_at = ?, updated_at = ? WHERE thread_id = ? AND status = 'pending'",
        )
        .run(nowIso, nowIso, id);
      deps.db
        .prepare(
          `UPDATE approvals
           SET status = 'expired', decided_at = COALESCE(decided_at, ?)
           WHERE status = 'pending' AND run_id IN (SELECT id FROM runs WHERE thread_id = ?)`,
        )
        .run(nowIso, id);

      for (const oc of orphanCards) {
        let attentionId: string | null = null;
        if (oc.content_json) {
          try {
            const parsed = JSON.parse(oc.content_json) as { attention_id?: unknown };
            if (typeof parsed.attention_id === 'string') attentionId = parsed.attention_id;
          } catch {
            attentionId = null;
          }
        }
        if (attentionId) {
          deps.db
            .prepare(
              `UPDATE attention_queue
               SET resolved_at = COALESCE(resolved_at, ?),
                   suppressed_reason = COALESCE(suppressed_reason, 'thread_deleted')
               WHERE resolved_at IS NULL AND id = ?`,
            )
            .run(nowIso, attentionId);
        }
        deps.db
          .prepare(
            `UPDATE attention_queue
             SET resolved_at = COALESCE(resolved_at, ?),
                 suppressed_reason = COALESCE(suppressed_reason, 'thread_deleted')
             WHERE resolved_at IS NULL AND kind = 'run_alert' AND ref_id = ?`,
          )
          .run(nowIso, oc.run_id ?? id);
        if (oc.run_id) {
          deps.db
            .prepare(
              `UPDATE attention_queue
               SET resolved_at = COALESCE(resolved_at, ?),
                   suppressed_reason = COALESCE(suppressed_reason, 'thread_deleted')
               WHERE resolved_at IS NULL AND dedupe_key = ?`,
            )
            .run(nowIso, `worker_card:${oc.run_id}:${oc.title.slice(0, 80)}`);
        }
        appendEventLog(deps.db, {
          eventType: 'card.updated',
          entityType: 'card',
          entityId: oc.id,
          payload: {
            card_id: oc.id,
            message_id: oc.message_id,
            thread_id: id,
            status: 'dismissed',
          },
          isTombstone: true,
          createdAt: nowIso,
        });
      }
      for (const oa of orphanApprovals) {
        appendEventLog(deps.db, {
          eventType: 'capsule.updated',
          entityType: 'approval',
          entityId: oa.id,
          payload: { approval_id: oa.id, status: 'expired' },
          isTombstone: true,
          createdAt: nowIso,
        });
      }

      deps.db.prepare('DELETE FROM messages_fts WHERE thread_id = ?').run(id);
      deps.db.prepare('DELETE FROM threads WHERE id = ?').run(id);
      appendEventLog(deps.db, {
        eventType: 'card.updated',
        entityType: 'thread',
        entityId: id,
        payload: { thread_id: id, deleted: true },
        isTombstone: true,
        createdAt: nowIso,
      });
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'thread',
        entityId: id,
        payload: { thread_id: id, deleted: true },
        isTombstone: true,
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, note: '删掉一段对话，不会抹掉我记住的事' });
  });

  app.get('/api/threads/:id/messages', (c) => {
    const id = c.req.param('id');
    const threadRow = deps.db.prepare('SELECT id FROM threads WHERE id = ?').get(id) as
      { id: string } | undefined;
    if (!threadRow) {
      throw new AiloraError('ERR_NOT_FOUND', `Thread "${id}" not found`);
    }
    const parsedQuery = CursorPageQuerySchema.parse({
      cursor: c.req.query('cursor'),
      limit: c.req.query('limit'),
    });
    const cursorRowId = parsedQuery.cursor ? Number.parseInt(parsedQuery.cursor, 10) : null;
    const sql =
      cursorRowId && Number.isFinite(cursorRowId)
        ? `SELECT rowid AS _cursor, * FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?`
        : `SELECT rowid AS _cursor, * FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT ?`;

    const rows = (
      cursorRowId && Number.isFinite(cursorRowId)
        ? deps.db.prepare(sql).all(id, cursorRowId, parsedQuery.limit)
        : deps.db.prepare(sql).all(id, parsedQuery.limit)
    ) as Array<{ _cursor: number } & Record<string, unknown>>;

    const last = rows.at(-1);
    const items = [...rows].reverse();
    return c.json({
      items,
      next_cursor: rows.length === parsedQuery.limit && last ? String(last._cursor) : null,
      active_stream: deps.router.getActiveStreamSnapshot(id),
    });
  });

  app.post('/api/threads/:id/messages', async (c) => {
    const body = await parseJsonRequest(c, PostMessageSchema);
    const outcome = await deps.router.handleUserTurn({
      threadId: c.req.param('id'),
      text: body.text,
      attachments: body.attachments,
      refs: body.refs,
      quote: body.quote,
      clientMutationId: body.client_mutation_id,
      traceId: c.get('traceId'),
      forceDurableRun: body.force_durable_run,
      deliveryIntent: body.delivery_intent,
    });
    return c.json(outcome, outcome.deduplicated ? 200 : 201);
  });

  app.post('/api/threads/:id/stop', (c) => {
    return c.json(deps.router.stopThreadGeneration(c.req.param('id')));
  });

  app.get('/api/sparks', (c) => {
    const rows = deps.db.prepare('SELECT * FROM sparks ORDER BY created_at DESC LIMIT 100').all();
    return c.json({ items: rows });
  });

  app.post('/api/sparks', async (c) => {
    const body = await parseJsonRequest(c, SparkCreateSchema);
    const spark = deps.steward.captureSpark({
      content: body.content,
      sourceThreadId: body.source_thread_id,
      sourceMessageId: body.source_message_id,
    });
    deps.wsHub.flushPendingEvents();
    return c.json(spark, 201);
  });

  app.patch('/api/sparks/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, SparkPatchSchema);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const res = deps.db
        .prepare('UPDATE sparks SET status = ?, linked_goal_id = ?, updated_at = ? WHERE id = ?')
        .run(body.status, body.linked_goal_id ?? null, nowIso, id);
      if (res.changes === 0) throw new AiloraError('ERR_NOT_FOUND', `Spark "${id}" not found`);
      appendEventLog(deps.db, {
        eventType: 'spark.updated',
        entityType: 'spark',
        entityId: id,
        payload: { spark_id: id, status: body.status },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(deps.db.prepare('SELECT * FROM sparks WHERE id = ?').get(id));
  });

  app.get('/api/approvals', (c) => {
    const rows = deps.db
      .prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT 100')
      .all();
    return c.json({ items: rows });
  });

  app.get('/api/requests', (c) => {
    const nowMs = Date.now();
    const approvalRows = deps.db
      .prepare(
        `SELECT a.*, m.thread_id
         FROM approvals a
         LEFT JOIN messages m ON m.id = a.card_message_id
         ORDER BY a.created_at DESC
         LIMIT 100`,
      )
      .all() as Array<{
      id: string;
      run_id: string;
      card_message_id: string;
      thread_id: string | null;
      connector: string;
      destination: string;
      use_case: string;
      impact_summary: string;
      risk_tier: 'low' | 'medium' | 'high';
      scope: 'once' | 'run' | 'always';
      status: 'pending' | 'approved' | 'denied' | 'expired';
      expires_at: string | null;
      created_at: string;
      dismissed_at?: string | null;
      checkpoint_id?: string | null;
      reissued_from_approval_id?: string | null;
    }>;

    const structuredCards = deps.db
      .prepare(
        `SELECT c.*, t.id AS active_thread_id
         FROM interaction_cards c
         LEFT JOIN threads t ON t.id = c.thread_id
         ORDER BY c.created_at DESC
         LIMIT 100`,
      )
      .all() as Array<{
      id: string;
      thread_id: string;
      message_id: string;
      run_id: string | null;
      approval_id: string | null;
      card_kind: string;
      title: string | null;
      questions_json: string;
      status: 'pending' | 'answered' | 'dismissed' | 'expired';
      blocks_presence: number;
      expires_at: string | null;
      created_at: string;
      active_thread_id: string | null;
    }>;

    const cardRows = deps.db
      .prepare(
        `SELECT m.id, m.thread_id, m.content_json, m.created_at
         FROM messages m
         JOIN threads t ON t.id = m.thread_id
         WHERE m.role = 'card'
         ORDER BY m.created_at DESC
         LIMIT 100`,
      )
      .all() as Array<{
      id: string;
      thread_id: string;
      content_json: string;
      created_at: string;
    }>;

    const approvalMsgIds = new Set(approvalRows.map((a) => a.card_message_id));
    const structuredMsgIds = new Set(structuredCards.map((sc) => sc.message_id));
    const checkpointRows = deps.db
      .prepare('SELECT * FROM human_checkpoints ORDER BY created_at DESC, rowid DESC LIMIT 100')
      .all() as unknown as Array<import('../approval/index.js').HumanCheckpointRow>;
    const checkpointMsgIds = new Set(checkpointRows.map((row) => row.card_message_id));

    const unified: Array<Record<string, unknown>> = approvalRows.map((a) => {
      const effectiveStatus =
        a.status === 'pending' && a.expires_at && Date.parse(a.expires_at) <= nowMs
          ? 'expired'
          : a.status;
      const projected = projectApprovalActionSummary({
        connector: a.connector,
        destination: formatApprovalDestinationLabel(a.use_case, a.destination, 'zh'),
        use_case: a.use_case,
        impact_summary: a.impact_summary,
        risk_tier: a.risk_tier,
        scope: a.scope,
        expires_at: a.expires_at,
      });
      return {
        id: a.id,
        source_kind: 'approval',
        title: a.impact_summary,
        subtitle: `${friendlyConnectorLabel(a.connector)} · ${formatApprovalDestinationLabel(a.use_case, a.destination, 'zh')}`,
        action_summary: projected.action_summary,
        risk_reason: projected.risk_reason,
        status: effectiveStatus,
        thread_id: a.thread_id ?? 'thread_main',
        message_id: a.card_message_id,
        approval_id: a.id,
        run_id: a.run_id,
        connector: a.connector,
        destination: formatApprovalDestinationLabel(a.use_case, a.destination, 'zh'),
        use_case: a.use_case,
        scope: a.scope,
        risk_tier: a.risk_tier,
        expires_at: a.expires_at,
        dismissed_at: a.dismissed_at ?? null,
        checkpoint_id: a.checkpoint_id ?? null,
        reissued_from_approval_id: a.reissued_from_approval_id ?? null,
        is_jumpable: effectiveStatus === 'pending' && !a.dismissed_at && Boolean(a.thread_id),
        created_at: a.created_at,
      };
    });

    for (const row of checkpointRows) {
      const rec = rowToCheckpointRecord(row);
      unified.push({
        id: rec.id,
        source_kind: 'checkpoint',
        checkpoint_id: rec.id,
        checkpoint_kind: rec.kind,
        title: rec.title,
        subtitle: rec.prompt,
        status: rec.status,
        thread_id: rec.thread_id,
        message_id: row.card_message_id,
        run_id: rec.run_id,
        expires_at: null,
        decided_at: rec.decided_at ?? null,
        created_at: rec.created_at,
        evidence: rec.evidence,
        spend: rec.spend ?? null,
        merged_payment: Boolean(parsePaymentRequestJson(row.payment_request_json)),
        is_jumpable: rec.status === 'pending' && Boolean(rec.thread_id),
      });
    }

    for (const sc of structuredCards) {
      if (sc.approval_id && approvalRows.some((a) => a.id === sc.approval_id)) continue;
      // Personality proposal cards are represented by the richer proposal entry below.
      if (sc.card_kind === 'proposal') continue;
      const effectiveStatus =
        sc.status === 'pending' && sc.expires_at && Date.parse(sc.expires_at) <= nowMs
          ? 'expired'
          : sc.status;
      let subtitle = '';
      try {
        const qs = JSON.parse(sc.questions_json) as Array<{ prompt?: string }>;
        subtitle = qs[0]?.prompt ?? '';
      } catch {
        // ignore
      }
      unified.push({
        id: sc.message_id,
        card_id: sc.id,
        source_kind: 'card',
        card_kind: sc.card_kind,
        title: sc.title || subtitle || '轻声确认',
        subtitle,
        status: effectiveStatus,
        thread_id: sc.thread_id,
        message_id: sc.message_id,
        expires_at: sc.expires_at,
        is_jumpable:
          effectiveStatus === 'pending' &&
          Boolean(sc.active_thread_id) &&
          (!sc.expires_at || Date.parse(sc.expires_at) > nowMs),
        created_at: sc.created_at,
      });
    }

    for (const msg of cardRows) {
      if (
        approvalMsgIds.has(msg.id) ||
        structuredMsgIds.has(msg.id) ||
        checkpointMsgIds.has(msg.id)
      ) {
        continue;
      }
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(msg.content_json) as Record<string, unknown>;
      } catch {
        // Ignore unparseable card payload
      }
      if (parsed['kind'] === 'checkpoint') continue;
      const rawStatus = typeof parsed['status'] === 'string' ? parsed['status'] : 'pending';
      const expiresAt = typeof parsed['expires_at'] === 'string' ? parsed['expires_at'] : null;
      const effectiveStatus =
        rawStatus === 'pending' && expiresAt && Date.parse(expiresAt) <= nowMs
          ? 'expired'
          : rawStatus === 'resolved'
            ? 'answered'
            : rawStatus;

      unified.push({
        id: msg.id,
        source_kind: 'card',
        title:
          (typeof parsed['title'] === 'string' && parsed['title']) ||
          (typeof parsed['prompt'] === 'string' && parsed['prompt']) ||
          '轻声确认',
        subtitle: typeof parsed['prompt'] === 'string' ? parsed['prompt'] : '',
        status: effectiveStatus,
        thread_id: msg.thread_id,
        message_id: msg.id,
        expires_at: expiresAt,
        is_jumpable: effectiveStatus === 'pending',
        created_at: msg.created_at,
      });
    }

    const proposalRows = deps.db
      .prepare(
        `SELECT p.id, p.thread_id, p.run_id, p.doc_key, p.reason_md, p.status,
                p.decided_at, p.created_at, p.card_id, p.card_message_id, t.title AS thread_title
         FROM personality_proposals p
         LEFT JOIN threads t ON t.id = p.thread_id
         ORDER BY p.created_at DESC
         LIMIT 100`,
      )
      .all() as Array<{
      id: string;
      thread_id: string | null;
      run_id: string | null;
      doc_key: 'IDENTITY.md' | 'SOUL.md' | 'USER.md';
      reason_md: string;
      status: 'pending' | 'approved' | 'rejected' | 'stale';
      decided_at: string | null;
      created_at: string;
      card_id?: string | null | undefined;
      card_message_id?: string | null | undefined;
      thread_title: string | null;
    }>;

    for (const p of proposalRows) {
      const docLabel =
        p.doc_key === 'SOUL.md' ? '心性' : p.doc_key === 'USER.md' ? '关于你' : '自述';
      const reasonFirstLine = p.reason_md.trim().split(/\n/)[0]?.trim() ?? '';
      unified.push({
        id: p.id,
        source_kind: 'proposal',
        proposal_kind: 'personality',
        doc_key: p.doc_key,
        title: `关于「${docLabel}」的一处修改提议`,
        subtitle: reasonFirstLine || `提议修改 ${p.doc_key}`,
        status: p.status,
        thread_id: p.thread_id ?? 'thread_main',
        message_id: p.card_message_id ?? '',
        expires_at: null,
        decided_at: p.decided_at,
        is_jumpable: p.status === 'pending' && Boolean(p.thread_id),
        created_at: p.created_at,
      });
    }

    unified.sort((a, b) =>
      String(b['created_at'] ?? '').localeCompare(String(a['created_at'] ?? '')),
    );
    return c.json({ items: unified });
  });

  app.get('/api/requests/:id', (c) => {
    const id = c.req.param('id');
    const nowMs = Date.now();
    const loadRun = (runId: string | null | undefined) => {
      if (!runId) return null;
      const row = deps.db
        .prepare(
          `SELECT id, title, status, worker_label, worker_adapter, summary_md, thread_id
           FROM runs WHERE id = ? AND agent_role <> 'verifier'`,
        )
        .get(runId) as Record<string, unknown> | undefined;
      return row ?? null;
    };
    const loadThread = (threadId: string | null | undefined) => {
      if (!threadId) return null;
      const row = deps.db
        .prepare('SELECT id, title, kind FROM threads WHERE id = ?')
        .get(threadId) as Record<string, unknown> | undefined;
      return row ?? null;
    };
    const parseJsonObject = (raw: unknown): Record<string, unknown> => {
      if (typeof raw !== 'string' || !raw.trim()) return {};
      try {
        const parsed = JSON.parse(raw) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      } catch {
        return {};
      }
    };
    const parseJsonArray = (raw: unknown): unknown[] => {
      if (typeof raw !== 'string' || !raw.trim()) return [];
      try {
        const parsed = JSON.parse(raw) as unknown;
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };
    const questionPrompt = (q: unknown): string => {
      if (q && typeof q === 'object' && 'prompt' in q) {
        const prompt = (q as { prompt?: unknown }).prompt;
        if (typeof prompt === 'string') return prompt;
      }
      return '';
    };

    // 1. Approval request
    const approval = deps.db
      .prepare(
        `SELECT a.*, m.thread_id, m.content_json AS message_content_json
         FROM approvals a
         LEFT JOIN messages m ON m.id = a.card_message_id
         WHERE a.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    if (approval) {
      const rawStatus = String(approval['status'] ?? 'pending');
      const expiresAt = (approval['expires_at'] as string | null) ?? null;
      const status =
        rawStatus === 'pending' && expiresAt && Date.parse(expiresAt) <= nowMs
          ? 'expired'
          : rawStatus;
      const approvalRun = loadRun((approval['run_id'] as string | null) ?? null);
      const threadId =
        (approval['thread_id'] as string | null) ??
        (approvalRun?.['thread_id'] as string | undefined) ??
        null;
      const projected = projectApprovalActionSummary({
        connector: String(approval['connector'] ?? ''),
        destination: String(approval['destination'] ?? ''),
        use_case: String(approval['use_case'] ?? ''),
        impact_summary: String(approval['impact_summary'] ?? '需要确认'),
        script_preview: (approval['script_preview'] as string | null) ?? null,
        risk_tier:
          approval['risk_tier'] === 'high' || approval['risk_tier'] === 'medium'
            ? approval['risk_tier']
            : 'low',
        scope:
          approval['scope'] === 'run' || approval['scope'] === 'always'
            ? approval['scope']
            : 'once',
        expires_at: expiresAt,
      });
      return c.json({
        id,
        source_kind: 'approval',
        title: String(approval['impact_summary'] ?? '需要确认'),
        subtitle: `${friendlyConnectorLabel(String(approval['connector'] ?? ''))} · ${formatApprovalDestinationLabel(String(approval['use_case'] ?? ''), String(approval['destination'] ?? ''), 'zh')}`,
        action_summary: projected.action_summary,
        risk_reason: projected.risk_reason,
        status,
        thread_id: threadId ?? 'thread_main',
        message_id: String(approval['card_message_id'] ?? ''),
        expires_at: expiresAt,
        created_at: String(approval['created_at'] ?? ''),
        decided_at: (approval['decided_at'] as string | null) ?? null,
        dismissed_at: (approval['dismissed_at'] as string | null) ?? null,
        questions: [],
        answers: null,
        approval: {
          id: String(approval['id']),
          connector: String(approval['connector'] ?? ''),
          destination: formatApprovalDestinationLabel(
            String(approval['use_case'] ?? ''),
            String(approval['destination'] ?? ''),
            'zh',
          ),
          destination_label_zh: formatApprovalDestinationLabel(
            String(approval['use_case'] ?? ''),
            String(approval['destination'] ?? ''),
            'zh',
          ),
          destination_label_en: formatApprovalDestinationLabel(
            String(approval['use_case'] ?? ''),
            String(approval['destination'] ?? ''),
            'en',
          ),
          use_case: String(approval['use_case'] ?? ''),
          impact_summary: String(approval['impact_summary'] ?? ''),
          action_summary: projected.action_summary,
          risk_reason: projected.risk_reason,
          script_preview: (approval['script_preview'] as string | null) ?? null,
          scope: String(approval['scope'] ?? 'once'),
          risk_tier: String(approval['risk_tier'] ?? 'low'),
          status,
          expires_at: expiresAt,
          decided_at: (approval['decided_at'] as string | null) ?? null,
          consumed_at: (approval['consumed_at'] as string | null) ?? null,
          granted_by_device_id: (approval['granted_by_device_id'] as string | null) ?? null,
          dismissed_at: (approval['dismissed_at'] as string | null) ?? null,
          dismissed_by_device_id: (approval['dismissed_by_device_id'] as string | null) ?? null,
          checkpoint_id: (approval['checkpoint_id'] as string | null) ?? null,
          spend_fingerprint: (approval['spend_fingerprint'] as string | null) ?? null,
          reissued_from_approval_id:
            (approval['reissued_from_approval_id'] as string | null) ?? null,
        },
        proposal: null,
        run: approvalRun,
        thread: loadThread(threadId),
      });
    }

    // 1b. Human checkpoint request (by checkpoint id or card message id)
    const checkpointRow = deps.db
      .prepare('SELECT * FROM human_checkpoints WHERE id = ? OR card_message_id = ? LIMIT 1')
      .get(id, id) as import('../approval/index.js').HumanCheckpointRow | undefined;
    if (checkpointRow) {
      const enriched = enrichCheckpointRecordForDisplay(deps.db, checkpointRow);
      return c.json({
        id: enriched.id,
        source_kind: 'checkpoint',
        checkpoint_kind: enriched.kind,
        title: enriched.title,
        subtitle: enriched.prompt,
        status: enriched.status,
        thread_id: enriched.thread_id,
        message_id: checkpointRow.card_message_id,
        expires_at: null,
        created_at: enriched.created_at,
        decided_at: enriched.decided_at ?? null,
        questions: [],
        answers: null,
        approval: null,
        proposal: null,
        checkpoint: enriched,
        evidence: enriched.evidence,
        run: loadRun(enriched.run_id),
        thread: loadThread(enriched.thread_id),
      });
    }

    // 2. Personality proposal (by proposal id, card id, or card message id)
    const proposal = deps.db
      .prepare(
        `SELECT * FROM personality_proposals
         WHERE id = ? OR card_id = ? OR card_message_id = ? LIMIT 1`,
      )
      .get(id, id, id) as Record<string, unknown> | undefined;
    if (proposal) {
      const docKey = String(proposal['doc_key'] ?? 'SOUL.md');
      const docLabel = docKey === 'SOUL.md' ? '心性' : docKey === 'USER.md' ? '关于你' : '自述';
      const reason = String(proposal['reason_md'] ?? '').trim();
      return c.json({
        id: String(proposal['id']),
        card_id: (proposal['card_id'] as string | null) ?? undefined,
        source_kind: 'proposal',
        proposal_kind: 'personality',
        doc_key: docKey,
        title: `关于「${docLabel}」的一处修改提议`,
        subtitle: reason.split(/\n/)[0]?.trim() || `提议修改 ${docKey}`,
        status: String(proposal['status'] ?? 'pending'),
        thread_id: (proposal['thread_id'] as string | null) ?? 'thread_main',
        message_id: (proposal['card_message_id'] as string | null) ?? '',
        expires_at: null,
        created_at: String(proposal['created_at'] ?? ''),
        decided_at: (proposal['decided_at'] as string | null) ?? null,
        questions: [],
        answers: null,
        approval: null,
        proposal: {
          id: String(proposal['id']),
          doc_key: docKey,
          base_sha256: String(proposal['base_sha256'] ?? ''),
          proposed_content_md: String(proposal['proposed_content_md'] ?? ''),
          diff_md: String(proposal['diff_md'] ?? ''),
          reason_md: reason,
          status: String(proposal['status'] ?? 'pending'),
          decided_at: (proposal['decided_at'] as string | null) ?? null,
        },
        run: loadRun((proposal['run_id'] as string | null) ?? null),
        thread: loadThread((proposal['thread_id'] as string | null) ?? null),
      });
    }

    // 3. Structured interaction card (by card id or message id)
    const card = deps.db
      .prepare(
        `SELECT c.*, m.content_json AS message_content_json, m.thread_id AS message_thread_id
         FROM interaction_cards c
         LEFT JOIN messages m ON m.id = c.message_id
         WHERE c.id = ? OR c.message_id = ?
         LIMIT 1`,
      )
      .get(id, id) as Record<string, unknown> | undefined;
    if (card) {
      const rawStatus = String(card['status'] ?? 'pending');
      const expiresAt = (card['expires_at'] as string | null) ?? null;
      const status =
        rawStatus === 'pending' && expiresAt && Date.parse(expiresAt) <= nowMs
          ? 'expired'
          : rawStatus;
      const questions = parseJsonArray(card['questions_json']);
      const msgContent = parseJsonObject(card['message_content_json']);
      const answersRaw = card['answers_json'] ?? msgContent['answers'];
      let answers: unknown = null;
      if (typeof answersRaw === 'string') {
        try {
          answers = JSON.parse(answersRaw) as unknown;
        } catch {
          answers = null;
        }
      } else if (answersRaw && typeof answersRaw === 'object') {
        answers = answersRaw;
      }
      const threadId = String(card['thread_id'] ?? card['message_thread_id'] ?? 'thread_main');
      const firstPrompt = questionPrompt(questions[0]);
      return c.json({
        id: String(card['message_id'] ?? id),
        card_id: String(card['id']),
        source_kind: 'card',
        card_kind: String(card['card_kind'] ?? 'question'),
        title: String(card['title'] ?? msgContent['title'] ?? (firstPrompt || '轻声确认')),
        subtitle:
          typeof msgContent['prompt'] === 'string'
            ? msgContent['prompt']
            : questionPrompt(questions[0]),
        status,
        thread_id: threadId,
        message_id: String(card['message_id'] ?? id),
        expires_at: expiresAt,
        created_at: String(card['created_at'] ?? ''),
        decided_at: (card['resolved_at'] as string | null) ?? null,
        questions,
        answers,
        selected_value: msgContent['selected_value'] ?? null,
        selected_label: msgContent['selected_label'] ?? null,
        approval: null,
        proposal: null,
        run: loadRun((card['run_id'] as string | null) ?? null),
        thread: loadThread(threadId),
      });
    }

    // 4. Legacy card message
    const msg = deps.db
      .prepare(
        'SELECT id, thread_id, role, content_json, run_id, created_at FROM messages WHERE id = ?',
      )
      .get(id) as Record<string, unknown> | undefined;
    if (msg && typeof msg['content_json'] === 'string') {
      const parsed = parseJsonObject(msg['content_json']);
      if (msg['role'] === 'card' || parsed['card_id'] || parsed['questions'] || parsed['options']) {
        const rawStatus = String(parsed['status'] ?? 'pending');
        const expiresAt = typeof parsed['expires_at'] === 'string' ? parsed['expires_at'] : null;
        const status =
          rawStatus === 'pending' && expiresAt && Date.parse(expiresAt) <= nowMs
            ? 'expired'
            : rawStatus === 'resolved'
              ? 'answered'
              : rawStatus;
        const questions = Array.isArray(parsed['questions'])
          ? parsed['questions']
          : Array.isArray(parsed['options'])
            ? [
                {
                  id: 'q1',
                  prompt:
                    (typeof parsed['prompt'] === 'string' && parsed['prompt']) ||
                    (typeof parsed['title'] === 'string' && parsed['title']) ||
                    '请确认',
                  kind: parsed['kind'] === 'multi' ? 'multi_select' : 'single_select',
                  options: parsed['options'],
                },
              ]
            : [];
        const answers =
          parsed['answers'] ??
          (parsed['selected_value'] !== undefined
            ? { selected_value: parsed['selected_value'], selected_label: parsed['selected_label'] }
            : null);
        const threadId = String(msg['thread_id'] ?? 'thread_main');
        return c.json({
          id: String(msg['id']),
          source_kind: 'card',
          title:
            (typeof parsed['title'] === 'string' && parsed['title']) ||
            (typeof parsed['prompt'] === 'string' && parsed['prompt']) ||
            '轻声确认',
          subtitle: typeof parsed['prompt'] === 'string' ? parsed['prompt'] : '',
          status,
          thread_id: threadId,
          message_id: String(msg['id']),
          expires_at: expiresAt,
          created_at: String(msg['created_at'] ?? parsed['created_at'] ?? ''),
          decided_at: (typeof parsed['resolved_at'] === 'string' && parsed['resolved_at']) || null,
          questions,
          answers,
          selected_value: parsed['selected_value'] ?? null,
          selected_label: parsed['selected_label'] ?? null,
          approval: null,
          proposal: null,
          run: loadRun((msg['run_id'] as string | null) ?? null),
          thread: loadThread(threadId),
        });
      }
    }

    throw new AiloraError('ERR_NOT_FOUND', `Request "${id}" not found`);
  });

  app.post('/api/approvals/:id/decide', async (c) => {
    const body = await parseJsonRequest(c, ApprovalDecideRouteSchema);
    const approvalId = c.req.param('id');
    const session = c.get('session');
    const normalizedDecision =
      body.decision === 'approve' || body.decision === 'approved' ? 'approve' : 'deny';
    const actorDeviceId = session?.deviceId ?? body.decided_by_device_id ?? 'user';
    const before = deps.approvalGate.getById(approvalId);
    if (!before) throw new AiloraError('ERR_NOT_FOUND', `Approval "${approvalId}" not found`);

    if (
      [body.remember_scope, body.remember_for_routine, body.remember_browser_session].filter(
        Boolean,
      ).length > 1
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Only one remember option may be combined in a single approval decision',
      );
    }

    if (body.remember_scope) {
      if (normalizedDecision !== 'approve') {
        throw new AiloraError('ERR_VALIDATION', 'remember_scope requires an approval');
      }
      if (before.risk_tier === 'high') {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'High-risk actions always require a fresh once confirmation',
        );
      }
      if (!PreapprovalStore.isGrantableCapabilityUseCase(before.use_case)) {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'Payments, permanent deletes, and external sends cannot be remembered as a long-lived grant',
        );
      }
      PreapprovalStore.validateCapabilityGrantTarget({
        connector: before.connector,
        destination: before.destination,
        use_case: before.use_case,
      });
    }

    if (body.remember_browser_session) {
      if (normalizedDecision !== 'approve') {
        throw new AiloraError('ERR_VALIDATION', 'remember_browser_session requires an approval');
      }
      if (before.risk_tier === 'high') {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'High-risk browser actions always require a fresh once confirmation',
        );
      }
      const metaRowForSession = before.run_id
        ? (deps.db
            .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
            .get(before.run_id) as { value_json: string } | undefined)
        : undefined;
      let routineBoundForSession = false;
      if (metaRowForSession) {
        try {
          const meta = JSON.parse(metaRowForSession.value_json) as { routine_id?: unknown };
          routineBoundForSession = typeof meta.routine_id === 'string' && Boolean(meta.routine_id);
        } catch {
          routineBoundForSession = false;
        }
      }
      if (
        before.connector.trim().toLowerCase() !== 'browser' ||
        !PreapprovalStore.isBrowserSessionGrantableUseCase(before.use_case) ||
        !before.run_id ||
        before.run_id === 'browser' ||
        routineBoundForSession
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'remember_browser_session requires a benign browser click/type approval in a task run',
        );
      }
    }

    let routineIdForRemember: string | undefined;
    if (body.remember_for_routine) {
      if (normalizedDecision !== 'approve') {
        throw new AiloraError('ERR_VALIDATION', 'remember_for_routine requires an approval');
      }
      if (before.risk_tier === 'high') {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'High-risk actions always require a fresh once confirmation',
        );
      }
      if (PreapprovalStore.isNonDelegableUseCase(before.use_case)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Payments, deletes, and external sends cannot be granted to an unattended routine',
        );
      }
      if (!before.run_id) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'remember_for_routine requires a scheduled routine run',
        );
      }
      const approvedRunId = before.run_id;
      const metaRow = deps.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(approvedRunId) as { value_json: string } | undefined;
      let routineId: string | undefined;
      if (metaRow) {
        try {
          const meta = JSON.parse(metaRow.value_json) as { routine_id?: unknown };
          if (typeof meta.routine_id === 'string' && meta.routine_id) routineId = meta.routine_id;
        } catch {
          routineId = undefined;
        }
      }
      if (!routineId) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'remember_for_routine requires a scheduled routine run',
        );
      }
      routineIdForRemember = routineId;
    }

    const updated = deps.approvalGate.decideApproval(approvalId, {
      decision: normalizedDecision,
      ...(body.scope ? { scope: body.scope } : {}),
      decided_by_device_id: actorDeviceId,
      ...(body.biometric_verified !== undefined
        ? { biometric_verified: body.biometric_verified }
        : {}),
    });
    if (
      updated.status === 'approved' &&
      updated.checkpoint_id &&
      updated.reissued_from_approval_id
    ) {
      const nowIso = new Date().toISOString();
      withImmediateTx(deps.db, () => {
        appendAuditLog(deps.db, {
          actor: actorDeviceId,
          plane: 'approval',
          action: 'checkpoint.payment_reconfirmed',
          targetRef: updated.checkpoint_id,
          metadata: {
            run_id: updated.run_id ?? null,
            approval_id: updated.id,
            original_approval_id: updated.reissued_from_approval_id,
            spend_fingerprint: updated.spend_fingerprint ?? null,
            device_id: actorDeviceId,
          },
          timestamp: nowIso,
        });
      });
    }

    if (body.remember_scope && updated.status === 'approved') {
      // Dedupe/merge by capability tuple inside PreapprovalStore. Never store safety red lines.
      preapprovalStore.createCapabilityGrant({
        connector: updated.connector,
        destination: updated.destination,
        use_case: updated.use_case,
        source_approval_id: updated.id,
        actorDeviceId,
      });
    }

    if (body.remember_browser_session && updated.status === 'approved' && updated.run_id) {
      new BrowserSessionGrantStore(deps.db).create({
        runId: updated.run_id,
        site: updated.destination,
        useCase: updated.use_case,
        sourceApprovalId: updated.id,
        actorDeviceId,
      });
    }

    if (routineIdForRemember && updated.status === 'approved') {
      const activeExisting = preapprovalStore
        .list(false)
        .some(
          (item) =>
            item.routine_id === routineIdForRemember &&
            item.connector === updated.connector &&
            item.destination === updated.destination &&
            item.use_case === updated.use_case &&
            Date.parse(item.expires_at) > Date.now(),
        );
      if (!activeExisting) {
        preapprovalStore.create(
          {
            connector: updated.connector,
            destination: updated.destination,
            use_case: updated.use_case,
            currency: 'USD',
            constraints: { source_approval_id: updated.id },
            expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
            routine_id: routineIdForRemember,
            max_actions: 200,
          },
          actorDeviceId,
        );
      }
    }

    if (updated.run_id) {
      const linkedRun = deps.runStore.getRunById(updated.run_id);
      if (
        linkedRun &&
        (linkedRun.status === 'awaiting_approval' || linkedRun.status === 'interrupted')
      ) {
        if (updated.status === 'approved') {
          const wasInterrupted = linkedRun.status === 'interrupted';
          deps.runStore.transitionRun(linkedRun.id, 'running', {
            reason: wasInterrupted ? 'approval_approved_interrupted' : 'approval_approved',
            leaseOwner: 'resume_pending',
            leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
            nextStep: 'resume_worker',
            ...(wasInterrupted
              ? {
                  recoveryState: {
                    ...parseRunRecoveryState(linkedRun.recovery_state_json),
                    resumed_at: new Date().toISOString(),
                  },
                }
              : {}),
          });
          deps.onApprovalDecided?.(updated);
          deps.progress?.note({
            threadId: linkedRun.thread_id,
            runId: linkedRun.id,
            state: 'working',
            reason: wasInterrupted ? 'approval_resumed_interrupted' : 'approval_approved',
            isRoot: !linkedRun.parent_run_id,
          });
        } else if (updated.status === 'denied') {
          deps.runStore.transitionRun(linkedRun.id, 'cancelled', {
            reason: 'approval_denied',
            acceptanceStatus: 'not_applicable',
          });
          deps.progress?.note({
            threadId: linkedRun.thread_id,
            runId: linkedRun.id,
            state: 'idle',
            reason: 'approval_denied',
            terminal: true,
            isRoot: !linkedRun.parent_run_id,
          });
        }
      }
    }

    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.post('/api/approvals/:id/revoke', (c) => {
    const session = c.get('session');
    const updated = deps.approvalGate.revokeApproval(
      c.req.param('id'),
      session?.deviceId ?? 'user',
    );
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.post('/api/approvals/:id/dismiss', (c) => {
    const session = c.get('session');
    const updated = dismissExpiredApproval(
      { db: deps.db, runStore: deps.runStore, approvalGate: deps.approvalGate },
      {
        approvalId: c.req.param('id'),
        actorDeviceId: session?.deviceId ?? 'user',
      },
    );
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.post('/api/approvals/:id/reissue', (c) => {
    const session = c.get('session');
    const result = reissueExpiredApproval(
      { db: deps.db, runStore: deps.runStore, approvalGate: deps.approvalGate },
      {
        approvalId: c.req.param('id'),
        actorDeviceId: session?.deviceId ?? 'user',
      },
    );
    deps.onRunResumed?.();
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, ...result });
  });

  app.get('/api/approval-policy', (c) => c.json(loadApprovalPolicy(deps.db)));

  app.patch('/api/approval-policy', async (c) => {
    const body = await parseJsonRequest(c, ApprovalPolicyPatchSchema);
    const cur = loadApprovalPolicy(deps.db);
    const next: ApprovalPolicyState = {
      web_fetch: body.web_fetch ?? cur.web_fetch,
      external_message: 'always_ask',
      payment_and_delete: 'always_once',
    };
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO system_meta (key, value, updated_at) VALUES ('approval_policy_v1', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(JSON.stringify(next), nowIso);
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'approval',
        action: 'approval.policy.updated',
        targetRef: 'approval_policy_v1',
        metadata: { ...next },
        timestamp: nowIso,
      });
    });
    return c.json(next);
  });

  app.post('/api/cards/:id/interact', (c) => {
    const id = c.req.param('id');
    const approval = deps.approvalGate.getById(id);
    if (!approval) {
      throw new AiloraError('ERR_NOT_FOUND', `Card or approval "${id}" not found`);
    }
    return c.json({
      approval,
      reissue_required: approval.status === 'expired',
    });
  });

  app.post('/api/cards/:id/resolve', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, CardResolveSchema);
    const cardRow = deps.db
      .prepare(
        'SELECT id, message_id, thread_id, run_id, card_kind, title, questions_json FROM interaction_cards WHERE id = ? OR message_id = ?',
      )
      .get(id, id) as
      | {
          id: string;
          message_id: string;
          thread_id: string;
          run_id: string | null;
          card_kind: string;
          title: string;
          questions_json: string;
        }
      | undefined;

    const targetMessageId = cardRow?.message_id ?? id;
    const row = deps.db
      .prepare('SELECT id, thread_id, role, content_json FROM messages WHERE id = ?')
      .get(targetMessageId) as
      | {
          id: string;
          thread_id: string;
          role: string;
          content_json: string;
        }
      | undefined;
    if (!row || row.role !== 'card') {
      throw new AiloraError('ERR_NOT_FOUND', `Card "${id}" not found`);
    }
    const linkedApproval = deps.db
      .prepare('SELECT id FROM approvals WHERE card_message_id = ?')
      .get(targetMessageId) as { id: string } | undefined;
    if (linkedApproval) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Approval requests must be resolved through /api/approvals/:id/decide',
      );
    }
    if (cardRow?.card_kind === 'proposal') {
      const linkedProposal = deps.db
        .prepare('SELECT id FROM personality_proposals WHERE card_id = ? OR card_message_id = ?')
        .get(cardRow.id, targetMessageId) as { id: string } | undefined;
      if (linkedProposal) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Proposal cards must be decided through /api/identity/proposals/${linkedProposal.id}/decide`,
        );
      }
    }

    const nowIso = new Date().toISOString();
    let current: Record<string, unknown> = {};
    try {
      const parsed = safeJsonParse(row.content_json, z.record(z.unknown()));
      current = parsed;
    } catch {
      current = {};
    }
    const cardTableStatus = body.status === 'denied' ? 'dismissed' : 'answered';
    const updatedContent = {
      ...current,
      status: body.status,
      ...(body.selected_value !== undefined ? { selected_value: body.selected_value } : {}),
      ...(body.selected_label !== undefined ? { selected_label: body.selected_label } : {}),
      ...(body.answers !== undefined ? { answers: body.answers } : {}),
      resolved_at: nowIso,
    };

    let reminderAction = '';
    if (typeof body.selected_value === 'string') reminderAction = body.selected_value;
    if (!reminderAction && body.answers) {
      const answersObj = body.answers as Record<string, unknown>;
      const raw = answersObj['trash_action'] ?? Object.values(answersObj)[0];
      if (typeof raw === 'string') reminderAction = raw;
      else if (Array.isArray(raw) && typeof raw[0] === 'string') reminderAction = raw[0];
    }
    let reminderResult: { restored: boolean; muted: boolean } | null = null;
    const reminderMeta = current['reminder'] as
      { target_kind?: string; target_id?: string } | undefined;
    if (
      cardRow?.card_kind === 'reminder' &&
      reminderMeta &&
      (reminderMeta.target_kind === 'item' || reminderMeta.target_kind === 'board') &&
      typeof reminderMeta.target_id === 'string'
    ) {
      const decision = applyTrashReminderDecision({
        db: deps.db,
        targetKind: reminderMeta.target_kind,
        targetId: reminderMeta.target_id,
        action: reminderAction || 'let_expire',
        ...(typeof current['attention_id'] === 'string'
          ? { attentionId: current['attention_id'] }
          : {}),
        nowIso,
      });
      reminderResult = { restored: decision.restored, muted: decision.muted };
    }

    withImmediateTx(deps.db, () => {
      deps.db
        .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
        .run(JSON.stringify(updatedContent), row.id);
      if (cardRow) {
        deps.db
          .prepare(
            `UPDATE interaction_cards
             SET status = ?, answers_json = COALESCE(?, answers_json), resolved_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            cardTableStatus,
            body.answers ? JSON.stringify(body.answers) : null,
            nowIso,
            nowIso,
            cardRow.id,
          );
        // Resolve the attention row tied to this card so the capsule/digest never keeps
        // showing a request the user has already answered or dismissed.
        const markAttention = (whereSql: string, ...params: string[]) =>
          deps.db
            .prepare(
              `UPDATE attention_queue
               SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, ?)
               WHERE resolved_at IS NULL AND ${whereSql}`,
            )
            .run(nowIso, cardTableStatus, ...params);
        const linkedAttentionId =
          typeof current['attention_id'] === 'string' ? current['attention_id'] : null;
        if (linkedAttentionId) {
          markAttention('id = ?', linkedAttentionId);
        }
        if (cardRow.card_kind === 'reminder') {
          if (reminderMeta?.target_kind && typeof reminderMeta.target_id === 'string') {
            markAttention(
              "kind = 'digest' AND ref_id = ?",
              `${reminderMeta.target_kind}:${reminderMeta.target_id}`,
            );
          }
        } else if (!linkedAttentionId) {
          markAttention(
            "kind IN ('run_alert', 'digest') AND ref_id = ? AND title = ?",
            cardRow.run_id ?? cardRow.thread_id,
            cardRow.title,
          );
          if (cardRow.run_id) {
            markAttention(
              'dedupe_key = ?',
              `worker_card:${cardRow.run_id}:${cardRow.title.slice(0, 80)}`,
            );
          }
        }
      }
      appendEventLog(deps.db, {
        eventType: 'card.updated',
        entityType: 'card',
        entityId: cardRow?.id ?? row.id,
        payload: {
          card_id: cardRow?.id ?? row.id,
          message_id: row.id,
          thread_id: row.thread_id,
          status: cardTableStatus,
        },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      id: row.id,
      thread_id: row.thread_id,
      status: cardTableStatus,
      ...(reminderResult ? { reminder: reminderResult } : {}),
    });
  });

  // ---------------------------------------------------------------------------
  // Wave 5 — Browser matrix, connector policies, pre-approvals, capabilities & receipts
  // ---------------------------------------------------------------------------
  app.get('/api/browser/sessions', (c) => {
    if (!deps.browserSessionManager) return c.json({ items: [] });
    const activeRaw = c.req.query('active');
    const activeOnly = activeRaw === '1' || activeRaw === 'true';
    return c.json({ items: deps.browserSessionManager.listSessions(activeOnly) });
  });

  app.post('/api/browser/sessions', async (c) => {
    if (!deps.browserSessionManager) {
      throw new AiloraError(
        'ERR_BROWSER_BRIDGE_UNAVAILABLE',
        'BrowserSessionManager is not attached',
      );
    }
    const body = await parseJsonRequest(
      c,
      z
        .object({
          run_id: z.string().min(1).max(128),
          thread_id: z.string().min(1).max(128).optional(),
          provider: BrowserProviderSchema.default('server-headless'),
          url: z.string().url().optional(),
          allowed_domains: z.array(z.string().min(1).max(160)).max(24).optional(),
          profile_key: z.string().min(1).max(120).optional(),
          tab_id: z.string().min(1).max(128).optional(),
        })
        .strict(),
    );
    const runRow = deps.db
      .prepare('SELECT id, thread_id FROM runs WHERE id = ?')
      .get(body.run_id) as { id: string; thread_id: string } | undefined;
    if (!runRow) throw new AiloraError('ERR_NOT_FOUND', `Run "${body.run_id}" not found`);
    const session = await deps.browserSessionManager.openSession({
      runId: runRow.id,
      threadId: body.thread_id ?? runRow.thread_id,
      provider: body.provider,
      ...(body.url ? { url: body.url } : {}),
      ...(body.allowed_domains ? { allowedDomains: body.allowed_domains } : {}),
      ...(body.profile_key ? { profileKey: body.profile_key } : {}),
      ...(body.tab_id ? { tabId: body.tab_id } : {}),
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ session }, 201);
  });

  app.get('/api/browser/sessions/:id', (c) => {
    if (!deps.browserSessionManager)
      throw new AiloraError('ERR_NOT_FOUND', 'Browser session not found');
    const session = deps.browserSessionManager.getSession(c.req.param('id'));
    if (!session) throw new AiloraError('ERR_NOT_FOUND', 'Browser session not found');
    return c.json({
      session,
      events: deps.browserSessionManager.listEvents(session.id),
    });
  });

  app.get('/api/browser/sessions/:id/events', (c) => {
    if (!deps.browserSessionManager)
      throw new AiloraError('ERR_NOT_FOUND', 'Browser session not found');
    const limitRaw = Number.parseInt(c.req.query('limit') ?? '100', 10);
    return c.json({
      items: deps.browserSessionManager.listEvents(
        c.req.param('id'),
        Number.isFinite(limitRaw) ? limitRaw : 100,
      ),
    });
  });

  app.post('/api/browser/sessions/:id/actions', async (c) => {
    if (!deps.browserSessionManager) {
      throw new AiloraError(
        'ERR_BROWSER_BRIDGE_UNAVAILABLE',
        'BrowserSessionManager is not attached',
      );
    }
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = BrowserActionRequestSchema.parse({
      ...rawBody,
      session_id: c.req.param('id'),
    });
    const result = await deps.browserSessionManager.performAction({ ...parsed, actor: 'user' });
    deps.wsHub.flushPendingEvents();
    return c.json(result, result.hard_stop ? 429 : 200);
  });

  for (const controlAction of ['takeover', 'handback'] as const) {
    app.post(`/api/browser/sessions/:id/${controlAction}`, async (c) => {
      if (!deps.browserSessionManager) {
        throw new AiloraError(
          'ERR_BROWSER_BRIDGE_UNAVAILABLE',
          'BrowserSessionManager is not attached',
        );
      }
      const result = await deps.browserSessionManager.performAction({
        session_id: c.req.param('id'),
        action: controlAction,
        actor: 'user',
      });
      deps.wsHub.flushPendingEvents();
      return c.json(result);
    });
  }

  app.post('/api/browser/sessions/:id/stop', async (c) => {
    if (!deps.browserSessionManager) {
      throw new AiloraError(
        'ERR_BROWSER_BRIDGE_UNAVAILABLE',
        'BrowserSessionManager is not attached',
      );
    }
    const session = await deps.browserSessionManager.closeSession(
      c.req.param('id'),
      'user_stopped',
      'user',
    );
    deps.wsHub.flushPendingEvents();
    return c.json({ session });
  });

  app.get('/api/browser/sessions/:id/screenshot', (c) => {
    if (!deps.browserSessionManager) throw new AiloraError('ERR_NOT_FOUND', 'Screenshot not found');
    const session = deps.browserSessionManager.getSession(c.req.param('id'));
    if (!session?.last_screenshot_path) {
      throw new AiloraError('ERR_NOT_FOUND', 'Screenshot not found');
    }
    const abs = resolve(workspaceDataDir, session.last_screenshot_path);
    if (!abs.startsWith(`${workspaceDataDir}${sep}`) || !existsSync(abs)) {
      throw new AiloraError('ERR_NOT_FOUND', 'Screenshot not found');
    }
    return new Response(new Uint8Array(readFileSync(abs)), {
      status: 200,
      headers: { 'content-type': 'image/png', 'cache-control': 'no-store' },
    });
  });

  app.post('/api/browser/bridge/pair', async (c) => {
    if (!deps.browserSessionManager) {
      throw new AiloraError('ERR_BROWSER_BRIDGE_UNAVAILABLE', 'BrowserBridge is not attached');
    }
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const label = typeof rawBody['label'] === 'string' ? rawBody['label'] : 'Browser Extension';
    const session = c.get('session');
    const pairing = deps.browserSessionManager.bridge.createPairingToken(label, session.deviceId);
    return c.json(pairing, 201);
  });

  app.get('/api/browser/bridge/status', (c) => {
    if (!deps.browserSessionManager) return c.json({ grants: [] });
    return c.json({ grants: deps.browserSessionManager.bridge.listActiveGrants() });
  });

  app.post('/api/browser/bridge/tokens/:id/revoke', (c) => {
    if (!deps.browserSessionManager) {
      throw new AiloraError('ERR_BROWSER_BRIDGE_UNAVAILABLE', 'BrowserBridge is not attached');
    }
    deps.browserSessionManager.bridge.revokeToken(c.req.param('id'), c.get('session').deviceId);
    return c.json({ ok: true });
  });

  app.get('/api/connector-policies', (c) => c.json({ items: connectorPolicy.list() }));

  app.put('/api/connector-policies/:connector', async (c) => {
    const body = await parseJsonRequest(c, ConnectorPolicyUpsertSchema);
    const updated = connectorPolicy.set(c.req.param('connector'), body, c.get('session').deviceId);
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.get('/api/authorizations', (c) => c.json({ items: listActiveAuthorizations(deps.db) }));

  app.post('/api/authorizations/:id/revoke', (c) => {
    const result = revokeAuthorization({
      db: deps.db,
      id: c.req.param('id'),
      actor: c.get('session').deviceId,
    });
    deps.wsHub.flushPendingEvents();
    return c.json(result);
  });

  app.get('/api/preapprovals', (c) => c.json({ items: preapprovalStore.list() }));

  app.post('/api/preapprovals', async (c) => {
    const body = await parseJsonRequest(c, ApprovalPreapprovalCreateSchema);
    const created = preapprovalStore.create(body, c.get('session').deviceId);
    deps.wsHub.flushPendingEvents();
    return c.json(created, 201);
  });

  app.post('/api/preapprovals/:id/revoke', (c) => {
    const updated = preapprovalStore.revoke(c.req.param('id'), c.get('session').deviceId);
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.get('/api/capability-grants', (c) =>
    c.json({
      items: preapprovalStore.listCapabilityGrants().map((grant) => ({
        ...grant,
        destination_label_zh: formatApprovalDestinationLabel(
          grant.use_case,
          grant.destination,
          'zh',
        ),
        destination_label_en: formatApprovalDestinationLabel(
          grant.use_case,
          grant.destination,
          'en',
        ),
      })),
    }),
  );

  app.post('/api/capability-grants/:id/revoke', (c) => {
    const updated = preapprovalStore.revokeCapabilityGrant(
      c.req.param('id'),
      c.get('session').deviceId,
    );
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.get('/api/browser-session-grants', (c) =>
    c.json({ items: new BrowserSessionGrantStore(deps.db).listActive() }),
  );

  app.post('/api/browser-session-grants/:id/revoke', (c) => {
    const updated = new BrowserSessionGrantStore(deps.db).revoke(
      c.req.param('id'),
      c.get('session').deviceId,
    );
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.post('/api/permissions/reset', (c) => {
    const actor = c.get('session').deviceId;
    const nowIso = new Date().toISOString();
    const connectorPoliciesReset = connectorPolicy.list().length;
    let revokedGrants = 0;
    let revokedPreapprovals = 0;
    let revokedBrowserSessionGrants = 0;
    withImmediateTx(deps.db, () => {
      const activeGrants = deps.db
        .prepare(
          'SELECT id, connector, destination, use_case FROM capability_grants WHERE revoked_at IS NULL',
        )
        .all() as Array<{
        id: string;
        connector: string;
        destination: string;
        use_case: string;
      }>;
      if (activeGrants.length > 0) {
        deps.db
          .prepare(
            'UPDATE capability_grants SET revoked_at = ?, updated_at = ? WHERE revoked_at IS NULL',
          )
          .run(nowIso, nowIso);
        for (const row of activeGrants) {
          appendAuditLog(deps.db, {
            actor,
            plane: 'approval',
            action: 'capability_grant.revoked',
            targetRef: row.id,
            metadata: {
              connector: row.connector,
              destination: row.destination,
              use_case: row.use_case,
              reason: 'permissions_reset',
            },
            timestamp: nowIso,
          });
        }
        revokedGrants = activeGrants.length;
      }
      const activePreapprovals = deps.db
        .prepare(
          'SELECT id, connector, use_case FROM approval_preapprovals WHERE revoked_at IS NULL',
        )
        .all() as Array<{ id: string; connector: string; use_case: string }>;
      if (activePreapprovals.length > 0) {
        deps.db
          .prepare('UPDATE approval_preapprovals SET revoked_at = ? WHERE revoked_at IS NULL')
          .run(nowIso);
        for (const row of activePreapprovals) {
          appendAuditLog(deps.db, {
            actor,
            plane: 'approval',
            action: 'preapproval.revoked',
            targetRef: row.id,
            metadata: {
              connector: row.connector,
              use_case: row.use_case,
              reason: 'permissions_reset',
            },
            timestamp: nowIso,
          });
        }
        revokedPreapprovals = activePreapprovals.length;
      }
      const activeSessionGrants = deps.db
        .prepare(
          `SELECT id, run_id, site, action_class FROM browser_session_grants
           WHERE revoked_at IS NULL`,
        )
        .all() as Array<{ id: string; run_id: string; site: string; action_class: string }>;
      if (activeSessionGrants.length > 0) {
        deps.db
          .prepare('UPDATE browser_session_grants SET revoked_at = ? WHERE revoked_at IS NULL')
          .run(nowIso);
        for (const row of activeSessionGrants) {
          appendAuditLog(deps.db, {
            actor,
            plane: 'approval',
            action: 'browser.session_grant.revoked',
            targetRef: row.id,
            metadata: {
              run_id: row.run_id,
              site: row.site,
              action_class: row.action_class,
              reason: 'permissions_reset',
            },
            timestamp: nowIso,
          });
        }
        revokedBrowserSessionGrants = activeSessionGrants.length;
      }
      deps.db.prepare("DELETE FROM system_meta WHERE key = 'approval_policy_v1'").run();
      deps.db.prepare('DELETE FROM connector_policies').run();
      appendAuditLog(deps.db, {
        actor,
        plane: 'approval',
        action: 'permissions.reset',
        targetRef: 'permissions',
        metadata: {
          revoked_capability_grants: revokedGrants,
          revoked_preapprovals: revokedPreapprovals,
          revoked_browser_session_grants: revokedBrowserSessionGrants,
          reset_connector_policies: connectorPoliciesReset,
        },
        timestamp: nowIso,
      });
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'permissions',
        entityId: 'reset',
        payload: {
          revoked_capability_grants: revokedGrants,
          revoked_preapprovals: revokedPreapprovals,
          revoked_browser_session_grants: revokedBrowserSessionGrants,
          reset_connector_policies: connectorPoliciesReset,
        },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      revoked_capability_grants: revokedGrants,
      revoked_preapprovals: revokedPreapprovals,
      revoked_browser_session_grants: revokedBrowserSessionGrants,
      reset_connector_policies: connectorPoliciesReset,
      approval_policy: loadApprovalPolicy(deps.db),
    });
  });

  app.get('/api/messages/:id/receipt', (c) => {
    const row = deps.db
      .prepare(
        'SELECT id, thread_id, role, content_json, run_id, created_at, cited_claim_ids_json FROM messages WHERE id = ?',
      )
      .get(c.req.param('id')) as
      | {
          id: string;
          thread_id: string;
          role: string;
          content_json: string;
          run_id: string | null;
          created_at: string;
          cited_claim_ids_json: string;
        }
      | undefined;
    if (!row) throw new AiloraError('ERR_NOT_FOUND', `Message "${c.req.param('id')}" not found`);
    const parsedContent = safeJsonParse<{
      text?: string;
      attachments?: Array<Record<string, unknown>>;
      refs?: Array<{ url?: string }>;
    }>(row.content_json);
    let citedIds: string[] = [];
    try {
      const rawIds = JSON.parse(row.cited_claim_ids_json) as unknown;
      if (Array.isArray(rawIds)) citedIds = rawIds.map((v) => String(v));
    } catch {
      citedIds = [];
    }
    let claimRows: Array<Record<string, unknown>> = [];
    if (citedIds.length > 0) {
      const placeholders = citedIds.map(() => '?').join(', ');
      claimRows = deps.db
        .prepare(
          `SELECT id, topic, text, source_quote, source_uri, source_message_id, status, version
           FROM claims WHERE id IN (${placeholders})`,
        )
        .all(...citedIds) as Array<Record<string, unknown>>;
    }
    const runRow = row.run_id
      ? (deps.db.prepare('SELECT id, status FROM runs WHERE id = ?').get(row.run_id) as
          { id: string; status: string } | undefined)
      : undefined;
    const stepsCount = row.run_id
      ? (
          deps.db
            .prepare('SELECT COUNT(*) AS cnt FROM run_steps WHERE run_id = ?')
            .get(row.run_id) as { cnt: number }
        ).cnt
      : 0;
    const approvalRows = row.run_id
      ? (deps.db
          .prepare('SELECT id FROM approvals WHERE run_id = ? ORDER BY created_at ASC')
          .all(row.run_id) as Array<{ id: string }>)
      : [];
    const sources = new Set<string>();
    for (const claim of claimRows) {
      if (typeof claim['source_uri'] === 'string' && claim['source_uri']) {
        sources.add(claim['source_uri']);
      }
    }
    for (const ref of parsedContent.refs ?? []) {
      if (typeof ref.url === 'string' && ref.url) sources.add(ref.url);
    }
    return c.json(
      MessageReceiptSchema.parse({
        message_id: row.id,
        thread_id: row.thread_id,
        role: row.role,
        created_at: row.created_at,
        text: parsedContent.text ?? '',
        cited_claim_ids: citedIds,
        cited_claims: claimRows.map((claim) => ({
          claim_id: String(claim['id']),
          topic: String(claim['topic'] ?? 'fact'),
          text: String(claim['text'] ?? ''),
          source_quote: String(claim['source_quote'] ?? ''),
          source_uri: (claim['source_uri'] as string | null) ?? null,
          source_message_id: (claim['source_message_id'] as string | null) ?? null,
          status: String(claim['status'] ?? 'active'),
          version: Number(claim['version'] ?? 1),
        })),
        provenance: {
          run_id: row.run_id,
          run_status: runRow?.status ?? null,
          steps_total: stepsCount,
          sources: [...sources].slice(0, 40),
          attachments: parsedContent.attachments ?? [],
          approval_ids: approvalRows.map((a) => a.id),
        },
        note: '逐条回执展示生成这条回复时实际召回的已确认记忆及其来源；外部网页内容始终按不可信数据处理。',
      }),
    );
  });

  app.post('/api/system/drain', (c) => {
    draining = true;
    let checkpointed = false;
    try {
      deps.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      checkpointed = true;
    } catch {
      checkpointed = false;
    }
    const activeRuns = (
      deps.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user')",
        )
        .get() as { cnt: number }
    ).cnt;
    setImmediate(() => deps.onDrain?.());
    return c.json({
      draining: true,
      checkpointed,
      active_runs: activeRuns,
      note: 'No new work is accepted; WAL checkpoint flushed.',
    });
  });

  app.get('/api/system/drain', (c) => {
    const activeRuns = (
      deps.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user')",
        )
        .get() as { cnt: number }
    ).cnt;
    return c.json({ draining, active_runs: activeRuns });
  });

  app.post('/api/system/resume', (c) => {
    draining = false;
    return c.json({ draining: false, note: 'Ailora resumed accepting new work.' });
  });

  app.get('/api/runs', (c) => {
    const rows = deps.db
      .prepare(
        `SELECT r.*,
                COALESCE(
                  (SELECT rs.name FROM run_steps rs WHERE rs.run_id = r.id AND rs.status = 'running' ORDER BY rs.step_index DESC LIMIT 1),
                  (SELECT rs.name FROM run_steps rs WHERE rs.run_id = r.id ORDER BY rs.step_index DESC LIMIT 1)
                ) AS active_step_name,
                (SELECT COUNT(*) FROM run_steps rs WHERE rs.run_id = r.id) AS step_count,
                (SELECT COUNT(*) FROM runs cr WHERE cr.parent_run_id = r.id AND cr.agent_role <> 'verifier') AS child_run_count,
                (SELECT br.version FROM run_brief_revisions br WHERE br.run_id = r.id ORDER BY br.version DESC LIMIT 1) AS brief_latest_revision_version,
                (SELECT br.acked_at FROM run_brief_revisions br WHERE br.run_id = r.id ORDER BY br.version DESC LIMIT 1) AS brief_latest_acked_at
         FROM runs r
         WHERE r.parent_run_id IS NULL AND r.agent_role <> 'verifier'
         ORDER BY r.created_at DESC
         LIMIT 100`,
      )
      .all() as Array<Record<string, unknown> & { id: string }>;
    const items = rows.map((row) => {
      const projection =
        typeof row['id'] === 'string' ? projectRunFootprint(deps.db, row['id']) : null;
      const {
        brief_latest_revision_version: briefLatestRevisionVersion,
        brief_latest_acked_at: briefLatestAckedAt,
        ...rest
      } = row;
      const briefVersion = Number(rest['brief_version'] ?? 1);
      const latestRevisionVersion =
        typeof briefLatestRevisionVersion === 'number' ? briefLatestRevisionVersion : briefVersion;
      return {
        ...rest,
        brief_version: briefVersion,
        brief_pending_ack:
          latestRevisionVersion > 1 &&
          (briefLatestAckedAt === null || briefLatestAckedAt === undefined),
        has_plan: projection?.has_plan ?? false,
        plan: projection?.plan ?? null,
        worker: projection?.worker ?? null,
        workers: projection?.workers ?? [],
        acceptance_status: projection?.acceptance_status ?? row['acceptance_status'] ?? 'unknown',
      };
    });
    return c.json({ items });
  });

  app.get('/api/runs/:id', (c) => {
    const run = deps.runStore.requireRun(c.req.param('id'));
    if (run.agent_role === 'verifier') {
      throw new AiloraError('ERR_NOT_FOUND', `Run "${run.id}" not found`);
    }
    const dedupeRunSteps = (rows: unknown[]): unknown[] => {
      const chosen = new Map<string, Record<string, unknown>>();
      for (const raw of rows) {
        if (!raw || typeof raw !== 'object') continue;
        const row = raw as Record<string, unknown>;
        const key = `${String(row['step_index'] ?? '')}::${String(row['capability'] ?? '')}`;
        const prev = chosen.get(key);
        if (
          !prev ||
          String(row['started_at'] ?? '').localeCompare(String(prev['started_at'] ?? '')) >= 0
        ) {
          chosen.set(key, row);
        }
      }
      return [...chosen.values()].sort(
        (a, b) =>
          Number(a['step_index'] ?? 0) - Number(b['step_index'] ?? 0) ||
          String(a['started_at'] ?? '').localeCompare(String(b['started_at'] ?? '')),
      );
    };
    const steps = dedupeRunSteps(
      deps.db
        .prepare('SELECT * FROM run_steps WHERE run_id = ? ORDER BY step_index ASC, started_at ASC')
        .all(run.id),
    );
    const childRunRows = deps.db
      .prepare(
        `SELECT * FROM runs
         WHERE parent_run_id = ? AND agent_role <> 'verifier'
         ORDER BY created_at ASC`,
      )
      .all(run.id) as Array<{ id: string } & Record<string, unknown>>;
    const childStepsStmt = deps.db.prepare(
      'SELECT * FROM run_steps WHERE run_id = ? ORDER BY step_index ASC, started_at ASC',
    );
    const childRuns = childRunRows.map((cr, idx) => ({
      label:
        (typeof cr['worker_label'] === 'string' && cr['worker_label']) ||
        `子智能体 ${String(idx + 1).padStart(2, '0')}`,
      run: cr,
      steps: dedupeRunSteps(childStepsStmt.all(cr.id)),
    }));
    const relatedIds = [run.id, ...childRunRows.map((cr) => cr.id)];
    const placeholders = relatedIds.map(() => '?').join(', ');
    const deliverables = deps.db
      .prepare(
        `SELECT li.id, li.title, li.artifact_kind, li.mime_type, li.bytes,
                b.id AS board_id
         FROM library_items li
         LEFT JOIN boards b ON b.entry_library_item_id = li.id
         WHERE li.deleted_at IS NULL AND li.source_run_id IN (${placeholders})
         ORDER BY li.created_at ASC`,
      )
      .all(...relatedIds);
    const checkpoint = deps.runStore.getLatestCheckpoint(run.id);
    const footprint = projectRunFootprint(deps.db, run.id);
    const recoveryState = parseRunRecoveryState(run.recovery_state_json);
    const handoff = deps.db
      .prepare('SELECT * FROM subagent_handoffs WHERE run_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(run.id) as Record<string, unknown> | undefined;
    const watchFindings = deps.db
      .prepare(
        `SELECT id, run_id, concern, severity, fingerprint, summary, status, created_at, resolved_at
         FROM watch_findings WHERE run_id = ? ORDER BY created_at DESC LIMIT 20`,
      )
      .all(run.id);
    // Legacy read-only rows: WATCH stopped writing `watch.*` router signals (ADR-0059).
    const watchSignals = deps.db
      .prepare(
        `SELECT id, signal_type, status, created_at FROM router_signals
         WHERE run_id = ? AND signal_type LIKE 'watch.%'
         ORDER BY created_at DESC LIMIT 20`,
      )
      .all(run.id);
    const checkpointStoreForRun = new CheckpointStore(deps.db);
    const checkpoints = checkpointStoreForRun
      .listRowsByRun(run.id)
      .map((row) => enrichCheckpointRecordForDisplay(deps.db, row));
    const pendingCheckpointRow = checkpointStoreForRun.latestPendingForRun(run.id);
    const pendingCheckpoint = pendingCheckpointRow
      ? enrichCheckpointRecordForDisplay(deps.db, pendingCheckpointRow)
      : null;
    const approvalRowsForRun = deps.db
      .prepare(
        `SELECT id, run_id, status, scope, risk_tier, connector, destination, use_case,
                impact_summary, expires_at, decided_at, dismissed_at, dismissed_by_device_id,
                checkpoint_id, spend_fingerprint, reissued_from_approval_id, created_at
         FROM approvals WHERE run_id = ? ORDER BY created_at DESC LIMIT 50`,
      )
      .all(run.id) as Array<Record<string, unknown>>;
    const approvalsForRun = approvalRowsForRun.map((row) => {
      const connector = String(row['connector'] ?? '');
      const destination = String(row['destination'] ?? '');
      const useCase = String(row['use_case'] ?? '');
      const impactSummary = String(row['impact_summary'] ?? '');
      const riskTier: 'low' | 'medium' | 'high' =
        row['risk_tier'] === 'high' || row['risk_tier'] === 'medium' ? row['risk_tier'] : 'low';
      const scope: 'once' | 'run' | 'always' =
        row['scope'] === 'run' || row['scope'] === 'always' ? row['scope'] : 'once';
      const projected = projectApprovalActionSummary({
        connector,
        destination: formatApprovalDestinationLabel(useCase, destination, 'zh'),
        use_case: useCase,
        impact_summary: impactSummary,
        risk_tier: riskTier,
        scope,
        expires_at: (row['expires_at'] as string | null) ?? null,
      });
      return {
        ...row,
        destination: formatApprovalDestinationLabel(useCase, destination, 'zh'),
        action_summary: projected.action_summary,
        risk_reason: projected.risk_reason,
      };
    });
    const briefRevisions = listBriefRevisions(deps.db, run.id, 50).map((revision) => {
      let parsedBrief: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(revision.brief_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedBrief = parsed as Record<string, unknown>;
        }
      } catch {
        parsedBrief = null;
      }
      return {
        id: revision.id,
        version: revision.version,
        cause: revision.cause,
        created_by: revision.created_by,
        created_at: revision.created_at,
        acked_at: revision.acked_at,
        ack_note: revision.ack_note,
        verification_route: revision.verification_route,
        route_rule_id: revision.route_rule_id,
        route_mapping_version: revision.route_mapping_version,
        acceptance_criteria: parseAcceptanceCriteriaJson(revision.acceptance_criteria_json),
        brief: parsedBrief,
      };
    });
    const briefStatus = getBriefRevisionStatus(deps.db, run.id);
    const latestRevision = briefRevisions[0] ?? null;
    const brief = {
      version: Math.max(briefStatus.latest_version, Number(run.brief_version ?? 1)),
      acked_version: briefStatus.acked_version,
      pending_ack:
        Math.max(briefStatus.latest_version, Number(run.brief_version ?? 1)) > 1 &&
        briefStatus.pending,
      latest_acked_at: latestRevision?.acked_at ?? null,
      revision_count: briefRevisions.length,
      revisions: briefRevisions,
    };
    return c.json({
      run: {
        ...run,
        brief_version: Number(run.brief_version ?? 1),
        plan_version: footprint?.plan_version ?? 0,
        acceptance_status: footprint?.acceptance_status ?? 'unknown',
        worker: footprint?.worker ?? null,
        recovery_state: recoveryState,
      },
      brief,
      brief_revisions: briefRevisions,
      handoff: handoff ?? null,
      steps,
      child_runs: childRuns,
      deliverables,
      latest_checkpoint: checkpoint,
      checkpoints,
      pending_checkpoint: pendingCheckpoint,
      approvals: approvalsForRun,
      footprint,
      plan_projection: footprint,
      watch_findings: watchFindings,
      watch_signals: watchSignals,
    });
  });

  app.post('/api/runs/:id/stop', (c) => {
    const runId = c.req.param('id');
    const stopped = deps.runStore.requestExplicitStop(runId);
    const treeRows = deps.db
      .prepare(
        `WITH RECURSIVE run_tree(id) AS (
           SELECT id FROM runs WHERE parent_run_id = ?
           UNION ALL
           SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
         )
         SELECT id FROM run_tree`,
      )
      .all(runId) as Array<{ id: string }>;
    for (const child of treeRows) {
      deps.progress?.note({
        threadId: stopped.thread_id,
        runId: child.id,
        state: 'idle',
        reason: 'explicit_stop_child',
        terminal: true,
        isRoot: false,
      });
    }
    deps.progress?.note({
      threadId: stopped.thread_id,
      runId: stopped.id,
      state: 'idle',
      reason: 'explicit_stop',
      terminal: true,
      isRoot: !stopped.parent_run_id,
    });
    deps.wsHub.flushPendingEvents();
    return c.json(stopped);
  });

  app.post('/api/runs/:id/pause', async (c) => {
    const id = c.req.param('id');
    const run = deps.runStore.requireRun(id);
    if (run.status === 'paused') {
      return c.json({ ok: true, run });
    }
    if (run.status !== 'running' && run.status !== 'queued') {
      throw new AiloraError('ERR_CONFLICT', `Run "${id}" is ${run.status} and cannot be paused`);
    }
    if (deps.runControl) {
      const res = await deps.runControl({ runId: id, action: 'pause' });
      if (!res.ok) {
        throw new AiloraError('ERR_CONFLICT', res.error ?? `Failed to pause run "${id}"`);
      }
    } else if (run.status === 'queued') {
      deps.runStore.transitionRun(id, 'paused', {
        reason: 'user_paused',
        nextStep: 'resume_worker',
        checkpointState: { paused_reason: 'user_paused', paused_at: new Date().toISOString() },
      });
    } else {
      throw new AiloraError('ERR_CONFLICT', 'Run control service is unavailable');
    }
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, run: deps.runStore.requireRun(id) });
  });

  app.post('/api/runs/:id/resume', async (c) => {
    const id = c.req.param('id');
    const run = deps.runStore.requireRun(id);
    const body = await parseJsonRequest(
      c,
      z
        .object({
          mode: z.enum(['resume', 'redo']).default('resume'),
          instruction: z.string().max(2000).optional(),
        })
        .strict(),
    );
    if (run.status === 'running' || run.status === 'queued') {
      return c.json({ ok: true, run, source_run_id: id, mode: 'resume' as const });
    }
    if (run.status !== 'paused' && run.status !== 'interrupted') {
      throw new AiloraError('ERR_CONFLICT', `Run "${id}" is ${run.status} and cannot be resumed`);
    }
    if (run.status === 'interrupted' && new CheckpointStore(deps.db).hasPendingForRun(id)) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'This run is waiting for a human checkpoint decision; decide it through POST /api/checkpoints/:id/decide',
      );
    }
    if (run.status === 'paused' && body.mode === 'redo') {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Run "${id}" is paused; only interrupted runs can be redone`,
      );
    }
    const nowIso = new Date().toISOString();
    const instruction = body.instruction?.trim();
    let resolvedRunId = id;
    let effectiveMode: 'resume' | 'redo' = body.mode;
    if (deps.runControl) {
      const res = await deps.runControl({
        runId: id,
        action: 'resume',
        mode: body.mode,
        ...(instruction ? { instruction } : {}),
      });
      if (!res.ok) {
        throw new AiloraError('ERR_CONFLICT', res.error ?? `Failed to resume run "${id}"`);
      }
      resolvedRunId = res.run_id ?? id;
      effectiveMode = res.mode ?? body.mode;
    } else if (run.status === 'interrupted') {
      if (body.mode === 'redo') {
        const redone = redoInterruptedRun({
          db: deps.db,
          store: deps.runStore,
          runId: id,
          ...(instruction ? { instruction } : {}),
          nowIso,
        });
        resolvedRunId = redone.newRun.id;
        effectiveMode = 'redo';
      } else {
        const resumed = resumeInterruptedRun({
          db: deps.db,
          store: deps.runStore,
          runId: id,
          ...(instruction ? { instruction } : {}),
          nowIso,
        });
        resolvedRunId = resumed.id;
        effectiveMode = 'resume';
      }
    } else {
      resumePausedRun({
        db: deps.db,
        store: deps.runStore,
        runId: id,
        ...(instruction ? { instruction } : {}),
        nowIso,
      });
    }
    deps.wsHub.flushPendingEvents();
    deps.onRunSpawned?.();
    return c.json({
      ok: true,
      run: deps.runStore.requireRun(resolvedRunId),
      source_run_id: id,
      mode: effectiveMode,
    });
  });

  app.post('/api/runs/:id/steer', async (c) => {
    const run = deps.runStore.requireRun(c.req.param('id'));
    const body = await parseJsonRequest(
      c,
      z
        .object({
          instruction: z.string().min(1).max(2000).optional(),
        })
        .extend(SteerBriefFieldsSchema.shape)
        .strict()
        .refine(
          (value) =>
            Boolean(value.instruction?.trim()) ||
            value.acceptance_criteria !== undefined ||
            value.verification_brief !== undefined,
          {
            message: 'instruction, acceptance_criteria, or verification_brief is required',
            path: ['instruction'],
          },
        ),
    );
    const nowIso = new Date().toISOString();
    const actor = c.get('session')?.deviceId ?? 'user';
    const updated = updateRunBrief({
      db: deps.db,
      runId: run.id,
      cause: 'steer',
      createdBy: actor,
      ...(body.acceptance_criteria !== undefined
        ? { acceptanceCriteria: body.acceptance_criteria }
        : {}),
      ...(body.verification_brief !== undefined
        ? { verificationBrief: body.verification_brief }
        : {}),
      ...(body.instruction?.trim() ? { instruction: body.instruction.trim() } : {}),
      nowIso,
      via: 'api_steer',
      auditActor: actor,
      auditPlane: 'interaction',
      auditAction: 'worker.steer',
    });
    deps.wsHub.flushPendingEvents();
    deps.onRunSpawned?.();
    return c.json({
      ok: true,
      run_id: run.id,
      signal_id: updated.signal_id,
      brief_version: updated.version,
      acknowledged: false,
      pending: true,
      verification_route: updated.routeDecision.route,
      route_rule_id: updated.routeDecision.matched_rule_id,
      ...(updated.route_downgrade_prevented ? { route_downgrade_prevented: true } : {}),
    });
  });

  app.get('/api/goals', (c) => {
    const rows = deps.db
      .prepare('SELECT * FROM goals ORDER BY updated_at DESC')
      .all() as unknown as GoalRouteRow[];
    const items = rows.map((goal) => {
      const linkedRoutines = loadGoalRoutines(deps.db, goal);
      const activity = loadGoalActivity(deps.db, goal, 20);
      return {
        ...goal,
        ...buildGoalRuntimeSummary(deps.db, goal, linkedRoutines, activity),
      };
    });
    return c.json({ items });
  });

  app.post('/api/goals', async (c) => {
    const body = await parseJsonRequest(c, GoalCreateSchema);
    const id = `gol_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    let requestedThreadId = body.thread_id?.trim() || null;
    let parentId: string | null = null;
    if (body.parent_id) {
      const parent = deps.db
        .prepare('SELECT id, thread_id, parent_id FROM goals WHERE id = ?')
        .get(body.parent_id) as
        { id: string; thread_id: string; parent_id: string | null } | undefined;
      if (!parent) {
        throw new AiloraError('ERR_VALIDATION', 'Parent Watch item was not found.');
      }
      if (parent.parent_id) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Sub-goals support one level only; add this item under the top-level goal instead.',
        );
      }
      if (requestedThreadId && requestedThreadId !== parent.thread_id) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Subgoal must belong to the same conversation as its parent.',
        );
      }
      requestedThreadId = parent.thread_id;
      parentId = parent.id;
    }
    const threadId = requestedThreadId ?? 'thread_main';
    if (!deps.db.prepare('SELECT id FROM threads WHERE id = ?').get(threadId)) {
      throw new AiloraError('ERR_VALIDATION', 'Target conversation was not found.');
    }
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO goals (id, kind, parent_id, title, subtitle, status, thread_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(
          id,
          body.kind ?? 'goal',
          parentId,
          body.title.trim(),
          body.subtitle ?? null,
          threadId,
          nowIso,
          nowIso,
        );
      appendEventLog(deps.db, {
        eventType: 'goal.updated',
        entityType: 'goal',
        entityId: id,
        payload: {
          goal_id: id,
          title: body.title.trim(),
          parent_id: parentId,
          thread_id: threadId,
          kind: body.kind ?? 'goal',
        },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    const createdGoal = deps.db
      .prepare('SELECT * FROM goals WHERE id = ?')
      .get(id) as unknown as GoalRouteRow;
    const linkedRoutines = loadGoalRoutines(deps.db, createdGoal);
    return c.json(
      {
        ...createdGoal,
        ...buildGoalRuntimeSummary(
          deps.db,
          createdGoal,
          linkedRoutines,
          loadGoalActivity(deps.db, createdGoal, 20),
        ),
      },
      201,
    );
  });

  app.patch('/api/goals/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, GoalPatchSchema);
    const nowIso = new Date().toISOString();
    let closedRoutineIds: string[] = [];
    let reopenedRoutineIds: string[] = [];
    withImmediateTx(deps.db, () => {
      const existing = deps.db
        .prepare('SELECT id, thread_id, status FROM goals WHERE id = ?')
        .get(id) as { id: string; thread_id: string; status: string } | undefined;
      if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Goal "${id}" not found`);
      if (body.title !== undefined) {
        deps.db
          .prepare('UPDATE goals SET title = ?, updated_at = ? WHERE id = ?')
          .run(body.title.trim(), nowIso, id);
      }
      if (body.subtitle !== undefined) {
        deps.db
          .prepare('UPDATE goals SET subtitle = ?, updated_at = ? WHERE id = ?')
          .run(body.subtitle, nowIso, id);
      }
      if (body.notes_md !== undefined) {
        deps.db
          .prepare('UPDATE goals SET notes_md = ?, updated_at = ? WHERE id = ?')
          .run(body.notes_md, nowIso, id);
      }
      if (body.kind !== undefined) {
        deps.db
          .prepare('UPDATE goals SET kind = ?, updated_at = ? WHERE id = ?')
          .run(body.kind, nowIso, id);
      }
      if (body.status !== undefined) {
        const transition = setGoalLifecycleStatus(deps.db, {
          goalId: id,
          status: body.status,
          nowIso,
        });
        closedRoutineIds = transition.closedRoutineIds;
        reopenedRoutineIds = transition.reopenedRoutineIds;
      }
      if (body.status === undefined) {
        appendEventLog(deps.db, {
          eventType: 'goal.updated',
          entityType: 'goal',
          entityId: id,
          payload: { goal_id: id },
          createdAt: nowIso,
        });
      }
    });
    deps.wsHub.flushPendingEvents();
    const updatedGoal = deps.db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as
      GoalRouteRow | undefined;
    if (!updatedGoal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${id}" not found`);
    const linkedRoutines = loadGoalRoutines(deps.db, updatedGoal);
    return c.json({
      ...updatedGoal,
      ...buildGoalRuntimeSummary(
        deps.db,
        updatedGoal,
        linkedRoutines,
        loadGoalActivity(deps.db, updatedGoal, 20),
      ),
      closed_routine_ids: closedRoutineIds,
      reopened_routine_ids: reopenedRoutineIds,
    });
  });

  app.get('/api/goals/:id/delete-impact', (c) => {
    const id = c.req.param('id');
    const goal = deps.db.prepare('SELECT id FROM goals WHERE id = ?').get(id) as
      { id: string } | undefined;
    if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${id}" not found`);
    const goalIds = collectGoalSubtreeIds(deps.db, id);
    const placeholders = goalIds.map(() => '?').join(',');
    const rows = deps.db
      .prepare(
        `SELECT id, title, enabled, goal_id, paused_by FROM routines
         WHERE goal_id IN (${placeholders})
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...goalIds) as Array<{
      id: string;
      title: string;
      enabled: number;
      goal_id: string;
      paused_by: string | null;
    }>;
    return c.json({
      goal_id: id,
      goal_ids: goalIds,
      routine_count: rows.length,
      routines: rows.map((row) => ({
        id: row.id,
        title: row.title,
        enabled: row.enabled,
        closed_by_goal: row.paused_by === 'goal_lifecycle',
      })),
    });
  });

  app.delete('/api/goals/:id', (c) => {
    const id = c.req.param('id');
    const nowIso = new Date().toISOString();
    let result: ReturnType<typeof deleteGoalTree> | undefined;
    withImmediateTx(deps.db, () => {
      result = deleteGoalTree(deps.db, { goalId: id, nowIso });
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'orchestrator',
        action: 'goal.deleted',
        targetRef: id,
        metadata: {
          deleted_goal_ids: result.goalIds,
          deleted_routine_ids: result.deletedRoutineIds,
          deleted_routine_titles: result.deletedRoutineTitles,
        },
        timestamp: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      deleted_goal_ids: result?.goalIds ?? [],
      deleted_routine_ids: result?.deletedRoutineIds ?? [],
      deleted_routine_titles: result?.deletedRoutineTitles ?? [],
    });
  });

  app.get('/api/goals/:id/detail', (c) => {
    const id = c.req.param('id');
    const goal = deps.db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as
      GoalRouteRow | undefined;
    if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${id}" not found`);

    const subgoals = deps.db
      .prepare('SELECT * FROM goals WHERE parent_id = ? ORDER BY created_at ASC')
      .all(id);
    const linkedRoutineRows = loadGoalRoutines(deps.db, goal);
    const linkedRoutines = linkedRoutineRows.map((r) => decorateRoutineRow(r));
    const activity = loadGoalActivity(deps.db, goal, 20);
    const summary = buildGoalRuntimeSummary(deps.db, goal, linkedRoutineRows, activity);
    const events = loadGoalEvents(deps.db, goal, 20);

    return c.json({
      goal,
      subgoals,
      routines: linkedRoutines,
      activity,
      events,
      ...summary,
    });
  });

  app.get('/api/boards', (c) => {
    const rows = deps.db
      .prepare(
        'SELECT * FROM boards WHERE deleted_at IS NULL ORDER BY pinned_to_rail DESC, sort_order ASC, created_at ASC',
      )
      .all();
    return c.json({ items: rows });
  });

  app.post('/api/boards', async (c) => {
    const body = await parseJsonRequest(c, BoardCreateSchema);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO boards (
             id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          body.id,
          body.slug,
          body.title,
          body.icon,
          body.kind,
          body.pinned_to_rail ? 1 : 0,
          body.sort_order ?? 0,
          JSON.stringify({}),
          nowIso,
          nowIso,
        );
      appendEventLog(deps.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: body.id,
        payload: { board_id: body.id, slug: body.slug, title: body.title },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(deps.db.prepare('SELECT * FROM boards WHERE id = ?').get(body.id), 201);
  });

  app.patch('/api/boards/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, BoardPatchSchema);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const row = deps.db
        .prepare(
          'SELECT id, entry_library_item_id, config_json FROM boards WHERE id = ? AND deleted_at IS NULL',
        )
        .get(id) as
        { id: string; entry_library_item_id: string | null; config_json: string } | undefined;
      if (!row) throw new AiloraError('ERR_NOT_FOUND', `Board "${id}" not found`);
      if (body.title !== undefined) {
        deps.db
          .prepare('UPDATE boards SET title = ?, updated_at = ? WHERE id = ?')
          .run(body.title, nowIso, id);
        if (row.entry_library_item_id) {
          const libRes = deps.db
            .prepare('UPDATE library_items SET title = ? WHERE id = ? AND deleted_at IS NULL')
            .run(body.title, row.entry_library_item_id);
          if (libRes.changes > 0) {
            appendEventLog(deps.db, {
              eventType: 'library.updated',
              entityType: 'library_item',
              entityId: row.entry_library_item_id,
              payload: { id: row.entry_library_item_id, title: body.title },
              createdAt: nowIso,
            });
          }
        }
      }
      if (body.icon !== undefined) {
        deps.db
          .prepare('UPDATE boards SET icon = ?, updated_at = ? WHERE id = ?')
          .run(body.icon, nowIso, id);
      }
      if (body.pinned_to_rail !== undefined) {
        deps.db
          .prepare('UPDATE boards SET pinned_to_rail = ?, updated_at = ? WHERE id = ?')
          .run(body.pinned_to_rail ? 1 : 0, nowIso, id);
      }
      if (body.sort_order !== undefined) {
        deps.db
          .prepare('UPDATE boards SET sort_order = ?, updated_at = ? WHERE id = ?')
          .run(body.sort_order, nowIso, id);
      }
      if (body.archived_to_home_at !== undefined) {
        deps.db
          .prepare('UPDATE boards SET archived_to_home_at = ?, updated_at = ? WHERE id = ?')
          .run(body.archived_to_home_at, nowIso, id);
      }
      if (
        body.state !== undefined ||
        body.state_replace !== undefined ||
        (body.delete_keys !== undefined && body.delete_keys.length > 0)
      ) {
        let prevCfg: Record<string, unknown> = {};
        try {
          prevCfg = JSON.parse(row.config_json) as Record<string, unknown>;
        } catch {
          prevCfg = {};
        }
        const prevState =
          prevCfg['state'] && typeof prevCfg['state'] === 'object'
            ? (prevCfg['state'] as Record<string, unknown>)
            : {};
        const mergedState: Record<string, unknown> = body.state_replace ? {} : { ...prevState };
        if (body.state) {
          for (const [k, v] of Object.entries(body.state)) {
            if (v !== undefined) {
              mergedState[k] = v;
            }
          }
        }
        if (body.delete_keys) {
          for (const k of body.delete_keys) {
            delete mergedState[k];
          }
        }
        if (Buffer.byteLength(JSON.stringify(mergedState), 'utf8') > 512 * 1024) {
          throw new AiloraError('ERR_VALIDATION', 'Board state exceeds 512 KB storage budget');
        }
        const nextCfg = { ...prevCfg, state: mergedState };
        deps.db
          .prepare('UPDATE boards SET config_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(nextCfg), nowIso, id);
      }
      appendEventLog(deps.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: id,
        payload: { board_id: id },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(deps.db.prepare('SELECT * FROM boards WHERE id = ?').get(id));
  });

  app.post('/api/boards/reorder', async (c) => {
    const body = await parseJsonRequest(
      c,
      z.object({ ordered_ids: z.array(z.string().min(1)).max(100) }).strict(),
    );
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      body.ordered_ids.forEach((boardId, idx) => {
        deps.db
          .prepare('UPDATE boards SET sort_order = ?, updated_at = ? WHERE id = ?')
          .run(idx, nowIso, boardId);
      });
      appendEventLog(deps.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: 'reorder',
        payload: { ordered_ids: body.ordered_ids },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    const rows = deps.db
      .prepare(
        'SELECT * FROM boards WHERE deleted_at IS NULL ORDER BY pinned_to_rail DESC, sort_order ASC, created_at ASC',
      )
      .all();
    return c.json({ items: rows });
  });

  app.delete('/api/boards/:id', (c) => {
    const id = c.req.param('id');
    const permanent = c.req.query('permanent') === 'true';
    const nowIso = new Date().toISOString();
    let entryLibId: string | null = null;
    const deletedLibIds: string[] = [];
    const purgePaths: string[] = [];

    withImmediateTx(deps.db, () => {
      const row = deps.db
        .prepare('SELECT id, entry_library_item_id, deleted_at FROM boards WHERE id = ?')
        .get(id) as
        { id: string; entry_library_item_id: string | null; deleted_at: string | null } | undefined;
      if (!row || (!permanent && row.deleted_at !== null)) {
        throw new AiloraError('ERR_NOT_FOUND', `Board "${id}" not found`);
      }
      entryLibId = row.entry_library_item_id;

      const boardHtmlPath = `library/${id}.html`;
      const linkedRows = deps.db
        .prepare(
          `SELECT id, storage_path FROM library_items
           WHERE id = ? OR storage_path = ?`,
        )
        .all(row.entry_library_item_id ?? '', boardHtmlPath) as Array<{
        id: string;
        storage_path: string;
      }>;

      if (permanent) {
        deps.db.prepare('DELETE FROM boards WHERE id = ?').run(id);
        for (const libRow of linkedRows) {
          const libDel = deps.db.prepare('DELETE FROM library_items WHERE id = ?').run(libRow.id);
          if (libDel.changes > 0) {
            deletedLibIds.push(libRow.id);
            if (libRow.storage_path) purgePaths.push(libRow.storage_path);
            appendEventLog(deps.db, {
              eventType: 'library.updated',
              entityType: 'library_item',
              entityId: libRow.id,
              payload: { id: libRow.id, permanent: true },
              isTombstone: true,
              createdAt: nowIso,
            });
          }
        }
      } else {
        deps.db
          .prepare('UPDATE boards SET deleted_at = ?, updated_at = ? WHERE id = ?')
          .run(nowIso, nowIso, id);
        for (const libRow of linkedRows) {
          const libDel = deps.db
            .prepare('UPDATE library_items SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
            .run(nowIso, libRow.id);
          if (libDel.changes > 0) {
            deletedLibIds.push(libRow.id);
            appendEventLog(deps.db, {
              eventType: 'library.updated',
              entityType: 'library_item',
              entityId: libRow.id,
              payload: { id: libRow.id },
              isTombstone: true,
              createdAt: nowIso,
            });
          }
        }
      }

      appendEventLog(deps.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: id,
        payload: { board_id: id, permanent },
        isTombstone: true,
        createdAt: nowIso,
      });
    });

    for (const relPath of purgePaths) {
      try {
        const safe = resolveSafeDataPath(workspaceDataDir, relPath);
        if (existsSync(safe.absPath) && statSync(safe.absPath).isFile()) {
          unlinkSync(safe.absPath);
        }
      } catch {
        // Ignore transient cleanup failure
      }
    }

    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      permanent,
      trashed: !permanent,
      deleted_library_item_id: entryLibId,
      deleted_library_item_ids: deletedLibIds,
    });
  });

  app.post('/api/boards/:id/restore', (c) => {
    const id = c.req.param('id');
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const row = deps.db
        .prepare('SELECT id, entry_library_item_id, deleted_at FROM boards WHERE id = ?')
        .get(id) as
        { id: string; entry_library_item_id: string | null; deleted_at: string | null } | undefined;
      if (!row) throw new AiloraError('ERR_NOT_FOUND', `Board "${id}" not found`);

      // Restoring must not re-pin an app the user had already unpinned before deleting it.
      // Soft delete keeps pinned_to_rail untouched; the ribbon query hides trashed boards.
      deps.db
        .prepare('UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE id = ?')
        .run(nowIso, id);

      const boardHtmlPath = `library/${id}.html`;
      const linkedRows = deps.db
        .prepare(
          `SELECT id FROM library_items
           WHERE deleted_at IS NOT NULL AND (id = ? OR storage_path = ?)`,
        )
        .all(row.entry_library_item_id ?? '', boardHtmlPath) as Array<{ id: string }>;
      for (const libRow of linkedRows) {
        deps.db.prepare('UPDATE library_items SET deleted_at = NULL WHERE id = ?').run(libRow.id);
        appendEventLog(deps.db, {
          eventType: 'library.updated',
          entityType: 'library_item',
          entityId: libRow.id,
          payload: { id: libRow.id, restored: true },
          createdAt: nowIso,
        });
      }

      appendEventLog(deps.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: id,
        payload: { board_id: id, restored: true },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      board: deps.db.prepare('SELECT * FROM boards WHERE id = ?').get(id),
    });
  });

  app.post('/api/library/bulk', async (c) => {
    const body = await parseJsonRequest(c, LibraryBulkBodySchema);
    const nowIso = new Date().toISOString();
    const boardIds = Array.from(new Set(body.board_ids ?? []));
    const itemIds = Array.from(new Set(body.library_item_ids ?? []));
    const boardResults: Array<{ id: string; ok: boolean; error?: string }> = [];
    const itemResults: Array<{ id: string; ok: boolean; error?: string }> = [];
    const purgePaths = new Set<string>();
    const trashedLinkedLibIds = new Set<string>();
    const restoredLinkedLibIds = new Set<string>();
    const removedLinkedLibIds = new Set<string>();

    withImmediateTx(deps.db, () => {
      if (body.action === 'trash') {
        for (const id of boardIds) {
          const row = deps.db
            .prepare('SELECT id, entry_library_item_id, deleted_at FROM boards WHERE id = ?')
            .get(id) as
            | { id: string; entry_library_item_id: string | null; deleted_at: string | null }
            | undefined;
          if (!row || row.deleted_at !== null) {
            boardResults.push({ id, ok: false, error: 'Board not found or already in Trash' });
            continue;
          }
          deps.db
            .prepare('UPDATE boards SET deleted_at = ?, updated_at = ? WHERE id = ?')
            .run(nowIso, nowIso, id);
          const linkedRows = deps.db
            .prepare(
              `SELECT id FROM library_items
               WHERE deleted_at IS NULL AND (id = ? OR storage_path = ?)`,
            )
            .all(row.entry_library_item_id ?? '', `library/${id}.html`) as Array<{ id: string }>;
          for (const libRow of linkedRows) {
            trashedLinkedLibIds.add(libRow.id);
            deps.db
              .prepare(
                'UPDATE library_items SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL',
              )
              .run(nowIso, libRow.id);
            appendEventLog(deps.db, {
              eventType: 'library.updated',
              entityType: 'library_item',
              entityId: libRow.id,
              payload: { id: libRow.id },
              isTombstone: true,
              createdAt: nowIso,
            });
          }
          appendEventLog(deps.db, {
            eventType: 'board.updated',
            entityType: 'board',
            entityId: id,
            payload: { board_id: id, bulk: true },
            isTombstone: true,
            createdAt: nowIso,
          });
          boardResults.push({ id, ok: true });
        }
        for (const id of itemIds) {
          const row = deps.db
            .prepare('SELECT id, deleted_at FROM library_items WHERE id = ?')
            .get(id) as { id: string; deleted_at: string | null } | undefined;
          if (!row) {
            itemResults.push({ id, ok: false, error: 'Item not found or already in Trash' });
            continue;
          }
          if (row.deleted_at !== null) {
            if (trashedLinkedLibIds.has(id)) {
              itemResults.push({ id, ok: true });
            } else {
              itemResults.push({ id, ok: false, error: 'Item not found or already in Trash' });
            }
            continue;
          }
          deps.db
            .prepare('UPDATE library_items SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
            .run(nowIso, id);
          const linkedBoards = deps.db
            .prepare('SELECT id FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NULL')
            .all(id) as Array<{ id: string }>;
          for (const brd of linkedBoards) {
            deps.db
              .prepare('UPDATE boards SET deleted_at = ?, updated_at = ? WHERE id = ?')
              .run(nowIso, nowIso, brd.id);
            appendEventLog(deps.db, {
              eventType: 'board.updated',
              entityType: 'board',
              entityId: brd.id,
              payload: { board_id: brd.id, bulk: true },
              isTombstone: true,
              createdAt: nowIso,
            });
          }
          appendEventLog(deps.db, {
            eventType: 'library.updated',
            entityType: 'library_item',
            entityId: id,
            payload: { id, bulk: true },
            isTombstone: true,
            createdAt: nowIso,
          });
          itemResults.push({ id, ok: true });
        }
      } else if (body.action === 'restore') {
        for (const id of boardIds) {
          const row = deps.db
            .prepare('SELECT id, entry_library_item_id FROM boards WHERE id = ?')
            .get(id) as { id: string; entry_library_item_id: string | null } | undefined;
          if (!row) {
            boardResults.push({ id, ok: false, error: 'Board not found' });
            continue;
          }
          deps.db
            .prepare('UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE id = ?')
            .run(nowIso, id);
          const linkedRows = deps.db
            .prepare(
              `SELECT id FROM library_items
               WHERE deleted_at IS NOT NULL AND (id = ? OR storage_path = ?)`,
            )
            .all(row.entry_library_item_id ?? '', `library/${id}.html`) as Array<{ id: string }>;
          for (const libRow of linkedRows) {
            restoredLinkedLibIds.add(libRow.id);
            deps.db
              .prepare('UPDATE library_items SET deleted_at = NULL WHERE id = ?')
              .run(libRow.id);
            appendEventLog(deps.db, {
              eventType: 'library.updated',
              entityType: 'library_item',
              entityId: libRow.id,
              payload: { id: libRow.id, restored: true },
              createdAt: nowIso,
            });
          }
          appendEventLog(deps.db, {
            eventType: 'board.updated',
            entityType: 'board',
            entityId: id,
            payload: { board_id: id, restored: true, bulk: true },
            createdAt: nowIso,
          });
          boardResults.push({ id, ok: true });
        }
        for (const id of itemIds) {
          const row = deps.db
            .prepare('SELECT id, deleted_at FROM library_items WHERE id = ?')
            .get(id) as { id: string; deleted_at: string | null } | undefined;
          if (!row) {
            itemResults.push({ id, ok: false, error: 'Item not found' });
            continue;
          }
          if (row.deleted_at === null && restoredLinkedLibIds.has(id)) {
            itemResults.push({ id, ok: true });
            continue;
          }
          deps.db.prepare('UPDATE library_items SET deleted_at = NULL WHERE id = ?').run(id);
          const linkedBoards = deps.db
            .prepare(
              'SELECT id FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NOT NULL',
            )
            .all(id) as Array<{ id: string }>;
          for (const brd of linkedBoards) {
            deps.db
              .prepare('UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE id = ?')
              .run(nowIso, brd.id);
            appendEventLog(deps.db, {
              eventType: 'board.updated',
              entityType: 'board',
              entityId: brd.id,
              payload: { board_id: brd.id, restored: true },
              createdAt: nowIso,
            });
          }
          appendEventLog(deps.db, {
            eventType: 'library.updated',
            entityType: 'library_item',
            entityId: id,
            payload: { id, restored: true },
            createdAt: nowIso,
          });
          itemResults.push({ id, ok: true });
        }
      } else {
        for (const id of boardIds) {
          const row = deps.db
            .prepare('SELECT id, entry_library_item_id FROM boards WHERE id = ?')
            .get(id) as { id: string; entry_library_item_id: string | null } | undefined;
          if (!row) {
            boardResults.push({ id, ok: false, error: 'Board not found' });
            continue;
          }
          const linkedRows = deps.db
            .prepare(
              `SELECT id, storage_path FROM library_items
               WHERE id = ? OR storage_path = ?`,
            )
            .all(row.entry_library_item_id ?? '', `library/${id}.html`) as Array<{
            id: string;
            storage_path: string;
          }>;
          deps.db.prepare('DELETE FROM boards WHERE id = ?').run(id);
          for (const libRow of linkedRows) {
            const del = deps.db.prepare('DELETE FROM library_items WHERE id = ?').run(libRow.id);
            if (del.changes > 0) {
              removedLinkedLibIds.add(libRow.id);
              if (libRow.storage_path) purgePaths.add(libRow.storage_path);
              appendEventLog(deps.db, {
                eventType: 'library.updated',
                entityType: 'library_item',
                entityId: libRow.id,
                payload: { id: libRow.id, permanent: true },
                isTombstone: true,
                createdAt: nowIso,
              });
            }
          }
          appendEventLog(deps.db, {
            eventType: 'board.updated',
            entityType: 'board',
            entityId: id,
            payload: { board_id: id, permanent: true },
            isTombstone: true,
            createdAt: nowIso,
          });
          boardResults.push({ id, ok: true });
        }
        for (const id of itemIds) {
          if (removedLinkedLibIds.has(id)) {
            itemResults.push({ id, ok: true });
            continue;
          }
          const existing = deps.db
            .prepare('SELECT id, storage_path FROM library_items WHERE id = ?')
            .get(id) as { id: string; storage_path: string } | undefined;
          if (!existing) {
            itemResults.push({ id, ok: false, error: 'Item not found' });
            continue;
          }
          const linkedBoards = deps.db
            .prepare('SELECT id FROM boards WHERE entry_library_item_id = ?')
            .all(id) as Array<{ id: string }>;
          deps.db.prepare('DELETE FROM boards WHERE entry_library_item_id = ?').run(id);
          for (const brd of linkedBoards) {
            appendEventLog(deps.db, {
              eventType: 'board.updated',
              entityType: 'board',
              entityId: brd.id,
              payload: { board_id: brd.id, permanent: true },
              isTombstone: true,
              createdAt: nowIso,
            });
          }
          deps.db.prepare('DELETE FROM library_items WHERE id = ?').run(id);
          if (existing.storage_path) purgePaths.add(existing.storage_path);
          appendEventLog(deps.db, {
            eventType: 'library.updated',
            entityType: 'library_item',
            entityId: id,
            payload: { id, permanent: true },
            isTombstone: true,
            createdAt: nowIso,
          });
          itemResults.push({ id, ok: true });
        }
      }
    });

    for (const relPath of purgePaths) {
      try {
        const safe = resolveSafeDataPath(workspaceDataDir, relPath);
        if (existsSync(safe.absPath) && statSync(safe.absPath).isFile()) {
          unlinkSync(safe.absPath);
        }
      } catch {
        // Ignore transient cleanup failure; URL is already gone from DB.
      }
    }

    deps.wsHub.flushPendingEvents();
    const succeeded =
      boardResults.filter((r) => r.ok).length + itemResults.filter((r) => r.ok).length;
    const failed =
      boardResults.filter((r) => !r.ok).length + itemResults.filter((r) => !r.ok).length;
    return c.json({
      ok: failed === 0,
      action: body.action,
      succeeded,
      failed,
      boards: boardResults,
      library_items: itemResults,
    });
  });

  app.get('/api/library', (c) => {
    const rows = deps.db
      .prepare(
        'SELECT * FROM library_items WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 100',
      )
      .all();
    return c.json({ items: rows });
  });

  app.get('/api/library/trash', (c) => {
    const retentionDays = 30;
    const nowMs = Date.now();
    const retentionMs = retentionDays * 24 * 60 * 60 * 1000;

    const libRows = deps.db
      .prepare(
        'SELECT * FROM library_items WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 100',
      )
      .all() as Array<Record<string, unknown> & { id: string; deleted_at: string }>;
    const boardRows = deps.db
      .prepare(
        'SELECT * FROM boards WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 100',
      )
      .all() as Array<
      Record<string, unknown> & {
        id: string;
        deleted_at: string;
        entry_library_item_id: string | null;
      }
    >;

    const boardByLibId = new Map<string, (typeof boardRows)[number]>();
    for (const b of boardRows) {
      if (b.entry_library_item_id) boardByLibId.set(b.entry_library_item_id, b);
    }

    const withRetention = <T extends { deleted_at: string }>(row: T) => {
      const deletedMs = Date.parse(row.deleted_at) || nowMs;
      const expiresAtMs = deletedMs + retentionMs;
      const daysRemaining = Math.max(0, Math.ceil((expiresAtMs - nowMs) / (24 * 60 * 60 * 1000)));
      return {
        ...row,
        expires_at: new Date(expiresAtMs).toISOString(),
        days_remaining: daysRemaining,
      };
    };

    const linkedLibIds = new Set(
      boardRows.map((b) => b.entry_library_item_id).filter((id): id is string => Boolean(id)),
    );
    const items = libRows
      .filter((row) => !linkedLibIds.has(row.id) && !boardByLibId.has(row.id))
      .map(withRetention);
    const boards = boardRows.map(withRetention);

    return c.json({
      retention_days: retentionDays,
      total_count: items.length + boards.length,
      items,
      library_items: items,
      boards,
    });
  });

  app.post('/api/library/trash/empty', (c) => {
    const nowIso = new Date().toISOString();
    const purgePaths: string[] = [];
    let purgedCount = 0;

    withImmediateTx(deps.db, () => {
      const libRows = deps.db
        .prepare('SELECT id, storage_path FROM library_items WHERE deleted_at IS NOT NULL')
        .all() as Array<{ id: string; storage_path: string }>;
      const boardRows = deps.db
        .prepare('SELECT id FROM boards WHERE deleted_at IS NOT NULL')
        .all() as Array<{ id: string }>;

      if (boardRows.length > 0) {
        deps.db.prepare('DELETE FROM boards WHERE deleted_at IS NOT NULL').run();
      }
      if (libRows.length > 0) {
        deps.db.prepare('DELETE FROM library_items WHERE deleted_at IS NOT NULL').run();
      }

      for (const lr of libRows) {
        if (lr.storage_path) purgePaths.push(lr.storage_path);
        appendEventLog(deps.db, {
          eventType: 'library.updated',
          entityType: 'library_item',
          entityId: lr.id,
          payload: { id: lr.id, purged: true },
          isTombstone: true,
          createdAt: nowIso,
        });
      }
      for (const br of boardRows) {
        appendEventLog(deps.db, {
          eventType: 'board.updated',
          entityType: 'board',
          entityId: br.id,
          payload: { board_id: br.id, purged: true },
          isTombstone: true,
          createdAt: nowIso,
        });
      }
      purgedCount = libRows.length + boardRows.length;
    });

    for (const relPath of purgePaths) {
      try {
        const safe = resolveSafeDataPath(workspaceDataDir, relPath);
        if (existsSync(safe.absPath) && statSync(safe.absPath).isFile()) {
          unlinkSync(safe.absPath);
        }
      } catch {
        // Ignore transient cleanup failure
      }
    }

    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, purged: purgedCount });
  });

  app.post('/api/library/upload', async (c) => {
    const contentType = c.req.header('content-type') ?? '';
    const maxBytes = 25 * 1024 * 1024;
    let title = '未命名文件';
    let mimeType = 'application/octet-stream';
    let uploadSource: 'chat' | 'library' = 'library';
    let bytes: Buffer;

    if (contentType.includes('multipart/form-data')) {
      const form = await c.req.formData();
      const fileEntry = form.get('file');
      if (!fileEntry || typeof fileEntry === 'string') {
        throw new AiloraError('ERR_VALIDATION', 'Missing uploaded file');
      }
      const suppliedTitle = form.get('title');
      title =
        (typeof suppliedTitle === 'string' && suppliedTitle.trim()) ||
        fileEntry.name ||
        '未命名文件';
      mimeType = fileEntry.type || 'application/octet-stream';
      const srcField = form.get('source');
      if (srcField === 'chat') uploadSource = 'chat';
      const ab = await fileEntry.arrayBuffer();
      if (ab.byteLength > maxBytes) {
        throw new AiloraError('ERR_VALIDATION', 'File exceeds 25 MB limit');
      }
      bytes = Buffer.from(ab);
    } else {
      const body = await parseJsonRequest(
        c,
        z
          .object({
            title: z.string().min(1).max(200),
            mime_type: z.string().min(1).max(120).default('text/markdown'),
            source: z.enum(['chat', 'library']).optional(),
            content_text: z.string().optional(),
            content_base64: z.string().optional(),
          })
          .strict(),
      );
      title = body.title.trim();
      mimeType = body.mime_type ?? 'application/octet-stream';
      if (body.source === 'chat') uploadSource = 'chat';
      if (body.content_base64 !== undefined) {
        bytes = Buffer.from(body.content_base64, 'base64');
      } else {
        bytes = Buffer.from(body.content_text ?? '', 'utf8');
      }
      if (bytes.byteLength > maxBytes) {
        throw new AiloraError('ERR_VALIDATION', 'File exceeds 25 MB limit');
      }
    }

    const id = `lib_${randomUUID()}`;
    const ext = resolveUploadExt(title, mimeType);
    const storagePath = `library/${id}${ext}`;
    const nowIso = new Date().toISOString();
    const contentHash = createHash('sha256').update(bytes).digest('hex');

    let artifactKind: 'markdown' | 'html_preview' | 'media' | 'file' = 'file';
    if (
      mimeType.startsWith('image/') ||
      mimeType.startsWith('video/') ||
      mimeType.startsWith('audio/')
    ) {
      artifactKind = 'media';
    } else if (mimeType.includes('markdown') || ext === '.md') {
      artifactKind = 'markdown';
    } else if (mimeType.includes('html') || ext === '.html') {
      artifactKind = 'html_preview';
    }

    const tags =
      uploadSource === 'chat'
        ? JSON.stringify(['chat_attachment', artifactKind])
        : JSON.stringify(['upload', artifactKind]);

    writeLibraryFile(workspaceDataDir, storagePath, bytes);
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
           ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          title,
          artifactKind,
          mimeType,
          contentHash,
          storagePath,
          bytes.byteLength,
          tags,
          nowIso,
        );
      appendEventLog(deps.db, {
        eventType: 'library.updated',
        entityType: 'library_item',
        entityId: id,
        payload: { title, artifact_kind: artifactKind },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(deps.db.prepare('SELECT * FROM library_items WHERE id = ?').get(id), 201);
  });

  app.get('/api/library/:id/raw', (c) => {
    const id = c.req.param('id');
    const item = deps.db
      .prepare('SELECT * FROM library_items WHERE id = ? AND deleted_at IS NULL')
      .get(id) as
      | { id: string; mime_type: string; storage_path: string; source_run_id: string | null }
      | undefined;
    if (!item) throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);

    const safe = resolveSafeDataPath(workspaceDataDir, item.storage_path);
    if (existsSync(safe.absPath) && statSync(safe.absPath).isFile()) {
      return buildRangedFileResponse(safe.absPath, item.mime_type, c.req.header('range'));
    }

    // Fallback for deliverables created by SOP runs where content lives in a board or assistant message
    const board = deps.db
      .prepare(
        'SELECT config_json FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NULL',
      )
      .get(id) as { config_json: string } | undefined;
    if (board) {
      try {
        const cfg = JSON.parse(board.config_json) as { html?: string };
        if (typeof cfg.html === 'string') {
          return new Response(cfg.html, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
      } catch {
        // Ignore invalid config JSON
      }
    }

    if (item.source_run_id) {
      const msg = deps.db
        .prepare(
          "SELECT content_json FROM messages WHERE run_id = ? AND role = 'ailora' ORDER BY created_at DESC LIMIT 1",
        )
        .get(item.source_run_id) as { content_json: string } | undefined;
      if (msg) {
        try {
          const parsed = JSON.parse(msg.content_json) as { text?: string };
          if (parsed.text) {
            return new Response(parsed.text, {
              status: 200,
              headers: { 'content-type': 'text/markdown; charset=utf-8' },
            });
          }
        } catch {
          // Ignore invalid JSON
        }
      }
    }

    return new Response('', {
      status: 200,
      headers: { 'content-type': item.mime_type || 'text/plain; charset=utf-8' },
    });
  });

  app.get('/api/library/:id/preview', (c) => {
    const id = c.req.param('id');
    const item = deps.db
      .prepare(
        'SELECT id, title, mime_type, storage_path FROM library_items WHERE id = ? AND deleted_at IS NULL',
      )
      .get(id) as
      { id: string; title: string; mime_type: string; storage_path: string } | undefined;
    if (!item) throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);

    const safe = resolveSafeDataPath(workspaceDataDir, item.storage_path);
    if (!existsSync(safe.absPath) || !statSync(safe.absPath).isFile()) {
      return c.json({ kind: 'binary', mime_type: item.mime_type });
    }
    const bytes = readFileSync(safe.absPath);
    return c.json(
      buildOfficeOrTextPreview({
        title: item.title,
        mimeType: item.mime_type,
        bytes,
      }),
    );
  });

  app.put('/api/library/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(
      c,
      z
        .object({
          title: z.string().min(1).max(200).optional(),
          content_text: z.string().max(4_000_000).optional(),
        })
        .strict(),
    );
    const existing = deps.db
      .prepare('SELECT * FROM library_items WHERE id = ? AND deleted_at IS NULL')
      .get(id) as
      | { id: string; title: string; storage_path: string; bytes: number; content_hash: string }
      | undefined;
    if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);

    const nowIso = new Date().toISOString();
    let nextBytes = existing.bytes;
    let nextHash = existing.content_hash;
    if (body.content_text !== undefined) {
      const buf = Buffer.from(body.content_text, 'utf8');
      writeLibraryFile(workspaceDataDir, existing.storage_path, buf);
      nextBytes = buf.byteLength;
      nextHash = createHash('sha256').update(buf).digest('hex');
    }

    withImmediateTx(deps.db, () => {
      deps.db
        .prepare('UPDATE library_items SET title = ?, bytes = ?, content_hash = ? WHERE id = ?')
        .run(body.title?.trim() ?? existing.title, nextBytes, nextHash, id);
      appendEventLog(deps.db, {
        eventType: 'library.updated',
        entityType: 'library_item',
        entityId: id,
        payload: { id },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(deps.db.prepare('SELECT * FROM library_items WHERE id = ?').get(id));
  });

  app.delete('/api/library/:id', (c) => {
    const id = c.req.param('id');
    const permanent = c.req.query('permanent') === 'true';
    const nowIso = new Date().toISOString();
    let purgePath: string | null = null;
    withImmediateTx(deps.db, () => {
      const existing = deps.db
        .prepare('SELECT id, storage_path, deleted_at FROM library_items WHERE id = ?')
        .get(id) as { id: string; storage_path: string; deleted_at: string | null } | undefined;
      if (!existing || (!permanent && existing.deleted_at !== null)) {
        throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);
      }

      const linkedBoards = deps.db
        .prepare('SELECT id FROM boards WHERE entry_library_item_id = ?')
        .all(id) as Array<{ id: string }>;

      if (permanent) {
        purgePath = existing.storage_path;
        if (linkedBoards.length > 0) {
          deps.db.prepare('DELETE FROM boards WHERE entry_library_item_id = ?').run(id);
          for (const brd of linkedBoards) {
            appendEventLog(deps.db, {
              eventType: 'board.updated',
              entityType: 'board',
              entityId: brd.id,
              payload: { board_id: brd.id, permanent: true },
              isTombstone: true,
              createdAt: nowIso,
            });
          }
        }
        deps.db.prepare('DELETE FROM library_items WHERE id = ?').run(id);
      } else {
        deps.db
          .prepare('UPDATE library_items SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
          .run(nowIso, id);
        if (linkedBoards.length > 0) {
          deps.db
            .prepare(
              'UPDATE boards SET deleted_at = ?, updated_at = ? WHERE entry_library_item_id = ? AND deleted_at IS NULL',
            )
            .run(nowIso, nowIso, id);
          for (const brd of linkedBoards) {
            appendEventLog(deps.db, {
              eventType: 'board.updated',
              entityType: 'board',
              entityId: brd.id,
              payload: { board_id: brd.id },
              isTombstone: true,
              createdAt: nowIso,
            });
          }
        }
      }
      appendEventLog(deps.db, {
        eventType: 'library.updated',
        entityType: 'library_item',
        entityId: id,
        payload: { id, permanent },
        isTombstone: true,
        createdAt: nowIso,
      });
    });

    if (purgePath) {
      try {
        const safe = resolveSafeDataPath(workspaceDataDir, purgePath);
        if (existsSync(safe.absPath) && statSync(safe.absPath).isFile()) {
          unlinkSync(safe.absPath);
        }
      } catch {
        // Ignore transient cleanup failure
      }
    }

    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, permanent, trashed: !permanent });
  });

  app.post('/api/library/:id/restore', (c) => {
    const id = c.req.param('id');
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const existing = deps.db.prepare('SELECT id FROM library_items WHERE id = ?').get(id) as
        { id: string } | undefined;
      if (!existing) {
        throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);
      }
      deps.db.prepare('UPDATE library_items SET deleted_at = NULL WHERE id = ?').run(id);

      const linkedBoards = deps.db
        .prepare('SELECT id FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NOT NULL')
        .all(id) as Array<{ id: string }>;
      if (linkedBoards.length > 0) {
        deps.db
          .prepare(
            'UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE entry_library_item_id = ? AND deleted_at IS NOT NULL',
          )
          .run(nowIso, id);
        for (const brd of linkedBoards) {
          appendEventLog(deps.db, {
            eventType: 'board.updated',
            entityType: 'board',
            entityId: brd.id,
            payload: { board_id: brd.id, restored: true },
            createdAt: nowIso,
          });
        }
      }

      appendEventLog(deps.db, {
        eventType: 'library.updated',
        entityType: 'library_item',
        entityId: id,
        payload: { id, restored: true },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      item: deps.db.prepare('SELECT * FROM library_items WHERE id = ?').get(id),
    });
  });

  app.post('/api/library/:id/promote-board', (c) => {
    const id = c.req.param('id');
    const item = deps.db
      .prepare('SELECT * FROM library_items WHERE id = ? AND deleted_at IS NULL')
      .get(id) as
      | {
          id: string;
          title: string;
          artifact_kind: string;
          mime_type: string;
          storage_path: string;
        }
      | undefined;
    if (!item) throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);

    const isHtml =
      item.artifact_kind === 'html_preview' ||
      item.mime_type.includes('html') ||
      item.storage_path.toLowerCase().endsWith('.html');
    if (!isHtml) {
      throw new AiloraError('ERR_VALIDATION', 'Only HTML items can be pinned to the ribbon');
    }

    const nowIso = new Date().toISOString();
    const existingBoard = deps.db
      .prepare('SELECT id FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NULL')
      .get(id) as { id: string } | undefined;

    if (existingBoard) {
      withImmediateTx(deps.db, () => {
        deps.db
          .prepare(
            'UPDATE boards SET pinned_to_rail = 1, archived_to_home_at = NULL, updated_at = ? WHERE id = ?',
          )
          .run(nowIso, existingBoard.id);
        appendEventLog(deps.db, {
          eventType: 'board.updated',
          entityType: 'board',
          entityId: existingBoard.id,
          payload: { board_id: existingBoard.id, pinned_to_rail: true },
          createdAt: nowIso,
        });
      });
      deps.wsHub.flushPendingEvents();
      return c.json(deps.db.prepare('SELECT * FROM boards WHERE id = ?').get(existingBoard.id));
    }

    const safe = resolveSafeDataPath(workspaceDataDir, item.storage_path);
    const rawHtml =
      existsSync(safe.absPath) && statSync(safe.absPath).isFile()
        ? readFileSync(safe.absPath, 'utf8')
        : '';
    const cleanedHtml = rawHtml
      .replace(/<script\b[^>]*\bsrc\s*=[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe>/gi, '')
      .replace(/<object\b[^>]*>[\s\S]*?<\/object>/gi, '')
      .replace(/<embed\b[^>]*>/gi, '')
      .trim();

    const boardId = `brd_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const slug = `board-${boardId.slice(4)}`;
    const targetTitle = item.title.trim().slice(0, 60) || '桌面应用';
    const nextConfigJson = JSON.stringify({
      html: cleanedHtml,
      app_mode: 'interactive',
      state: {},
    });

    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO boards (
             id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id, config_json, created_at, updated_at
           ) VALUES (?, ?, ?, 'layout-grid', 'html_app', 1, 0, ?, ?, ?, ?)`,
        )
        .run(boardId, slug, targetTitle, item.id, nextConfigJson, nowIso, nowIso);
      appendEventLog(deps.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: boardId,
        payload: { board_id: boardId, slug, title: targetTitle },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(deps.db.prepare('SELECT * FROM boards WHERE id = ?').get(boardId), 201);
  });

  app.get('/api/fs/tree', (c) => {
    const reqPath = c.req.query('path') ?? '/';
    const listing = listSafeDirectory(workspaceDataDir, reqPath);
    return c.json({ root_label: 'workspace', ...listing });
  });

  app.get('/api/fs/read', (c) => {
    const reqPath = c.req.query('path') ?? '';
    if (!reqPath) throw new AiloraError('ERR_VALIDATION', 'Query param "path" is required');
    return c.json(readSafeFilePreview(workspaceDataDir, reqPath));
  });

  app.get('/api/fs/raw', (c) => {
    const reqPath = c.req.query('path') ?? '';
    if (!reqPath) throw new AiloraError('ERR_VALIDATION', 'Query param "path" is required');
    const preview = readSafeFilePreview(workspaceDataDir, reqPath);
    const { absPath } = resolveSafeDataPath(workspaceDataDir, reqPath);
    return buildRangedFileResponse(absPath, preview.mime_type, c.req.header('range'));
  });

  app.get('/api/identity/files', (c) => {
    return c.json({ items: deps.projector.getIdentityDocs() });
  });

  app.put('/api/identity/files/:name', async (c) => {
    const name = c.req.param('name');
    if (
      name !== 'IDENTITY.md' &&
      name !== 'SOUL.md' &&
      name !== 'USER.md' &&
      name !== 'MEMORY.md'
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Identity file must be IDENTITY.md, SOUL.md, USER.md, or MEMORY.md',
      );
    }
    const body = await parseJsonRequest(c, IdentityPutSchema);
    const result = deps.projector.reconcileUserEdit(name as IdentityDocKey, body.content_md);
    deps.wsHub.flushPendingEvents();
    return c.json(result);
  });

  app.get('/api/identity/files/:name/history', (c) => {
    const name = c.req.param('name');
    if (
      name !== 'IDENTITY.md' &&
      name !== 'SOUL.md' &&
      name !== 'USER.md' &&
      name !== 'MEMORY.md'
    ) {
      throw new AiloraError('ERR_VALIDATION', 'Unknown identity document');
    }
    return c.json({ items: deps.projector.getIdentityDocHistory(name as IdentityDocKey) });
  });

  app.post('/api/identity/files/:name/undo', (c) => {
    const name = c.req.param('name');
    if (
      name !== 'IDENTITY.md' &&
      name !== 'SOUL.md' &&
      name !== 'USER.md' &&
      name !== 'MEMORY.md'
    ) {
      throw new AiloraError('ERR_VALIDATION', 'Unknown identity document');
    }
    const result = deps.projector.undoLastIdentityDocEdit(name as IdentityDocKey);
    if (!result.ok) throw new AiloraError('ERR_CONFLICT', result.error ?? 'Nothing to undo');
    deps.wsHub.flushPendingEvents();
    return c.json(result);
  });

  app.get('/api/identity/proposals', (c) => {
    const status = c.req.query('status');
    const rows = status
      ? (deps.db
          .prepare(
            `SELECT id, doc_key, reason_md, status, decided_at, card_id, card_message_id,
                    created_at, updated_at
             FROM personality_proposals WHERE status = ? ORDER BY created_at DESC LIMIT 100`,
          )
          .all(status) as unknown[])
      : (deps.db
          .prepare(
            `SELECT id, doc_key, reason_md, status, decided_at, card_id, card_message_id,
                    created_at, updated_at
             FROM personality_proposals ORDER BY created_at DESC LIMIT 100`,
          )
          .all() as unknown[]);
    return c.json({ items: rows });
  });

  app.get('/api/identity/proposals/:id', (c) => {
    const proposal = getPersonalityProposal(deps.db, c.req.param('id'));
    if (!proposal) throw new AiloraError('ERR_NOT_FOUND', 'Proposal not found');
    return c.json(proposal);
  });

  app.post('/api/identity/proposals/:id/decide', async (c) => {
    const body = await parseJsonRequest(c, IdentityProposalDecisionSchema);
    const result = decidePersonalityProposal({
      db: deps.db,
      projector: deps.projector,
      proposalId: c.req.param('id'),
      decision: body.decision,
    });
    if (result.status === 'missing') {
      throw new AiloraError('ERR_NOT_FOUND', 'Proposal not found');
    }
    if (result.status === 'stale') {
      throw new AiloraError('ERR_CONFLICT', 'This document changed after the proposal was made');
    }
    if (result.status === 'already_decided') {
      throw new AiloraError('ERR_CONFLICT', 'This proposal was already decided');
    }
    deps.wsHub.flushPendingEvents();
    return c.json(result);
  });

  app.get('/api/memory/claims', (c) => {
    const query = c.req.query('q') ?? '';
    return c.json({ items: deps.steward.recallClaims({ query, limit: 30 }) });
  });

  app.delete('/api/memory/claims/:id', (c) => {
    const forgotten = deps.steward.forgetClaim(c.req.param('id'));
    deps.wsHub.flushPendingEvents();
    return c.json(forgotten);
  });

  app.post('/api/memory/rollback', async (c) => {
    const body = await parseJsonRequest(c, RollbackBodySchema);
    const restored = deps.steward.rollbackClaimToVersion(
      body.claim_id,
      body.target_version,
      body.reason,
    );
    deps.wsHub.flushPendingEvents();
    return c.json(restored);
  });

  app.get('/api/memory/claims/:id/explain', (c) => {
    return c.json(deps.steward.explainClaim(c.req.param('id')));
  });

  app.get('/api/memory/alignment', (c) => {
    const alignment = readAlignmentDocument(workspaceDataDir);
    return c.json({
      content_md: alignment.content_md,
      version: alignment.version,
      inferred: true,
    });
  });

  app.put('/api/memory/alignment', async (c) => {
    const body = await parseJsonRequest(
      c,
      z.object({ content_md: z.string().min(1).max(20_000) }).strict(),
    );
    const nowIso = new Date().toISOString();
    const abs = join(workspaceDataDir, 'memory', 'ALIGNMENT.md');
    mkdirSync(join(workspaceDataDir, 'memory'), { recursive: true });
    const existing = readAlignmentDocument(workspaceDataDir);
    if (existing.exists) {
      const prior = existing.content_md;
      withImmediateTx(deps.db, () => {
        deps.db
          .prepare(
            `INSERT INTO config_snapshots (id, target_path, sha256, content_json, actor, reason, created_at)
             VALUES (?, 'memory/ALIGNMENT.md', ?, ?, 'user', 'alignment_user_edit', ?)`,
          )
          .run(
            `snp_${randomUUID()}`,
            createHash('sha256').update(prior, 'utf8').digest('hex'),
            JSON.stringify({ content_md: prior }),
            nowIso,
          );
      });
    }
    const nextVersion = existing.version + 1;
    const rendered = renderAlignmentDocument(body.content_md.trim(), nextVersion, nowIso);
    writeFileSync(abs, rendered, 'utf8');
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, version: nextVersion, content_md: rendered });
  });

  app.post('/api/attention/:id/feedback', async (c) => {
    const body = await parseJsonRequest(
      c,
      z.object({ feedback: z.enum(['accepted', 'ignored', 'snoozed']) }).strict(),
    );
    const updated = deps.attentionGate.recordFeedback(c.req.param('id'), body.feedback);
    return c.json(updated);
  });

  app.get('/api/search', (c) => {
    const q = (c.req.query('q') ?? '').trim().slice(0, 120);
    if (!q) {
      return c.json({
        claims: [],
        messages: [],
        library_items: [],
        boards: [],
        goals: [],
        workspace_files: [],
      });
    }
    const escapedLike = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    const qLower = q.toLowerCase();

    const claimCandidates = deps.steward.recallClaims({ query: q, limit: 15 });
    const likeClaimRows = deps.db
      .prepare(
        `SELECT * FROM claims
         WHERE status = 'active' AND tier != 'pending'
           AND (text LIKE ? ESCAPE '\\' OR source_quote LIKE ? ESCAPE '\\')
         ORDER BY salience DESC, updated_at DESC
         LIMIT 15`,
      )
      .all(escapedLike, escapedLike) as Array<{
      id: string;
      topic: string;
      text: string;
      source_quote: string;
    }>;

    const claimSeen = new Set<string>();
    const claims: Array<{ claim: unknown; score: number }> = [];
    for (const row of likeClaimRows) {
      claimSeen.add(row.id);
      claims.push({ claim: row, score: 1 });
    }
    for (const entry of claimCandidates) {
      if (claimSeen.has(entry.claim.id)) continue;
      if (
        entry.claim.text.toLowerCase().includes(qLower) ||
        entry.claim.source_quote.toLowerCase().includes(qLower) ||
        entry.score >= 0.35
      ) {
        claimSeen.add(entry.claim.id);
        claims.push(entry);
      }
    }

    const cleanTokens = q
      .replace(/[^\p{L}\p{N}_]+/gu, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 6)
      .map((t) => `"${t}"`)
      .join(' OR ');

    const ftsMessages = cleanTokens
      ? (deps.db
          .prepare(
            `SELECT m.id, m.thread_id, m.role, m.content_json, m.created_at
             FROM messages_fts
             JOIN messages m ON m.id = messages_fts.message_id
             WHERE messages_fts MATCH ?
               AND m.role IN ('user', 'ailora')
             LIMIT 15`,
          )
          .all(cleanTokens) as Array<{
          id: string;
          thread_id: string;
          role: string;
          content_json: string;
          created_at: string;
        }>)
      : [];

    const likeMessages = deps.db
      .prepare(
        `SELECT id, thread_id, role, content_json, created_at
         FROM messages
         WHERE role IN ('user', 'ailora')
           AND content_json LIKE ? ESCAPE '\\'
         ORDER BY created_at DESC
         LIMIT 15`,
      )
      .all(escapedLike) as Array<{
      id: string;
      thread_id: string;
      role: string;
      content_json: string;
      created_at: string;
    }>;

    const msgMap = new Map<string, (typeof ftsMessages)[number]>();
    for (const row of ftsMessages) msgMap.set(row.id, row);
    for (const row of likeMessages) {
      if (!msgMap.has(row.id)) msgMap.set(row.id, row);
    }

    const threadRows = deps.db.prepare('SELECT id, title FROM threads').all() as Array<{
      id: string;
      title: string;
    }>;
    const threadTitles = new Map(threadRows.map((t) => [t.id, t.title]));
    const makeSnippet = (raw: string): string => {
      let text = raw;
      try {
        const parsed = JSON.parse(raw) as { text?: unknown };
        if (typeof parsed.text === 'string') text = parsed.text;
      } catch {
        // fall back to raw JSON text
      }
      const compact = text.replace(/\s+/g, ' ').trim();
      if (!compact) return '';
      const idx = compact.toLowerCase().indexOf(qLower);
      if (idx < 0) return compact.slice(0, 160);
      const startIdx = Math.max(0, idx - 52);
      const endIdx = Math.min(compact.length, idx + q.length + 96);
      return `${startIdx > 0 ? '…' : ''}${compact.slice(startIdx, endIdx)}${endIdx < compact.length ? '…' : ''}`;
    };

    const messages = Array.from(msgMap.values())
      .slice(0, 15)
      .map((m) => {
        return {
          ...m,
          snippet: makeSnippet(m.content_json),
          thread_title: threadTitles.get(m.thread_id) ?? '',
        };
      });

    const libraryRows = deps.db
      .prepare(
        `SELECT id, title, artifact_kind, mime_type, bytes, tags_json, created_at
         FROM library_items
         WHERE deleted_at IS NULL
           AND (title LIKE ? ESCAPE '\\' OR tags_json LIKE ? ESCAPE '\\')
         ORDER BY created_at DESC
         LIMIT 15`,
      )
      .all(escapedLike, escapedLike) as Array<{
      id: string;
      title: string;
      artifact_kind: string;
      mime_type: string;
      bytes: number;
      tags_json: string | null;
      created_at: string;
    }>;
    const libraryItems = libraryRows.map((row) => ({
      ...row,
      snippet: row.title.toLowerCase().includes(qLower)
        ? row.title
        : (row.tags_json ?? '')
            .replace(/[[\]"']/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 160),
    }));

    const boardRows = deps.db
      .prepare(
        `SELECT id, slug, title, kind, config_json, updated_at
         FROM boards
         WHERE deleted_at IS NULL
         ORDER BY updated_at DESC
         LIMIT 300`,
      )
      .all() as Array<{
      id: string;
      slug: string;
      title: string;
      kind: string;
      config_json: string;
      updated_at: string;
    }>;
    const boards: Array<Record<string, unknown>> = [];
    for (const row of boardRows) {
      let summary = '';
      try {
        const cfg = JSON.parse(row.config_json) as { summary?: unknown };
        if (typeof cfg.summary === 'string') summary = cfg.summary;
      } catch {
        summary = '';
      }
      if (row.title.toLowerCase().includes(qLower) || summary.toLowerCase().includes(qLower)) {
        boards.push({
          id: row.id,
          slug: row.slug,
          title: row.title,
          kind: row.kind,
          summary: summary.slice(0, 180),
          updated_at: row.updated_at,
          snippet: row.title.toLowerCase().includes(qLower) ? row.title : summary.slice(0, 160),
        });
        if (boards.length >= 15) break;
      }
    }

    const goalRows = deps.db
      .prepare(
        `SELECT id, kind, parent_id, title, subtitle, status, updated_at
         FROM goals
         WHERE title LIKE ? ESCAPE '\\' OR subtitle LIKE ? ESCAPE '\\' OR status LIKE ? ESCAPE '\\'
         ORDER BY updated_at DESC
         LIMIT 15`,
      )
      .all(escapedLike, escapedLike, escapedLike) as Array<{
      id: string;
      kind: string;
      parent_id: string | null;
      title: string;
      subtitle: string | null;
      status: string;
      updated_at: string;
    }>;
    const goals = goalRows.map((row) => ({
      ...row,
      snippet: row.subtitle ? `${row.title} · ${row.subtitle}` : row.title,
    }));

    const workspaceFiles: Array<{
      path: string;
      name: string;
      size: number;
      modified_at: string;
      mime_type: string;
    }> = [];
    const skipDirs = new Set([
      'vault',
      'data',
      'cache',
      'logs',
      'library',
      'memory',
      '.snapshots',
      'quarantine',
      'node_modules',
      '.git',
      'dist',
    ]);
    let visitedEntries = 0;
    const walk = (absDir: string, relDir: string, depth: number): void => {
      if (depth > 5 || visitedEntries > 500 || workspaceFiles.length >= 20) return;
      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (workspaceFiles.length >= 20 || visitedEntries > 500) return;
        visitedEntries += 1;
        if (ent.name.startsWith('.') || isBlockedFsPath(ent.name)) continue;
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        const abs = join(absDir, ent.name);
        if (ent.isDirectory()) {
          if (skipDirs.has(ent.name.toLowerCase())) continue;
          walk(abs, rel, depth + 1);
          continue;
        }
        if (!ent.isFile()) continue;
        if (!ent.name.toLowerCase().includes(qLower)) continue;
        try {
          const st = statSync(abs);
          workspaceFiles.push({
            path: `/${rel}`,
            name: ent.name,
            size: st.size,
            modified_at: st.mtime.toISOString(),
            mime_type: guessMimeType(ent.name),
          });
        } catch {
          // ignore transient file
        }
      }
    };
    walk(workspaceDataDir, '', 0);

    return c.json({
      claims: claims.slice(0, 15),
      messages,
      library_items: libraryItems,
      boards,
      goals,
      workspace_files: workspaceFiles,
    });
  });

  app.get('/api/settings', (c) => {
    const state = deps.db.prepare('SELECT * FROM user_state WHERE id = 1').get();
    const themeMeta = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'theme_id'")
      .get() as { value: string } | undefined;
    const prefsRow = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'")
      .get() as { value: string } | undefined;
    const uiPrefs = prefsRow
      ? (() => {
          try {
            return UiPrefsSchema.parse(JSON.parse(prefsRow.value));
          } catch {
            return UiPrefsSchema.parse({});
          }
        })()
      : UiPrefsSchema.parse({});
    return c.json({
      user_state: state,
      theme_id: themeMeta?.value ?? 'cotton-paper',
      ui_prefs: uiPrefs,
      runtime: {
        sandbox_ready: deps.sandboxReady === true,
      },
    });
  });

  app.patch('/api/settings', async (c) => {
    const body = await parseJsonRequest(c, SettingsPatchSchema);
    const nowIso = new Date().toISOString();

    if (body.theme_id !== undefined && body.theme_id !== 'system' && !isThemeId(body.theme_id)) {
      throw new AiloraError('ERR_VALIDATION', `Unknown theme_id "${body.theme_id}"`);
    }

    if (body.custom_palette !== undefined) {
      const base = getThemeColors('cotton-paper');
      const merged: Record<string, string> = { ...base };
      for (const key of COLOR_TOKEN_KEYS) {
        if (body.custom_palette[key] !== undefined) {
          merged[key] = body.custom_palette[key];
        }
      }
      const audit = auditThemeContrast(merged as unknown as ThemeColorTokens);
      if (!audit.ok) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Custom DTCG palette failed WCAG 2.1 AA contrast validation',
          { details: { failures: audit.failures } },
        );
      }
    }

    const prefsRow = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'")
      .get() as { value: string } | undefined;
    const currentPrefs = prefsRow
      ? (() => {
          try {
            return UiPrefsSchema.parse(JSON.parse(prefsRow.value));
          } catch {
            return UiPrefsSchema.parse({});
          }
        })()
      : UiPrefsSchema.parse({});

    const nextPrefs = UiPrefsSchema.parse({
      ...currentPrefs,
      ...(body.font_scale !== undefined ? { font_scale: body.font_scale } : {}),
      ...(body.quiet_hours_enabled !== undefined
        ? { quiet_hours_enabled: body.quiet_hours_enabled }
        : {}),
      ...(body.quiet_hours_start !== undefined
        ? { quiet_hours_start: body.quiet_hours_start }
        : {}),
      ...(body.quiet_hours_end !== undefined ? { quiet_hours_end: body.quiet_hours_end } : {}),
      ...(body.proactive_reminders_enabled !== undefined
        ? { proactive_reminders_enabled: body.proactive_reminders_enabled }
        : {}),
      ...(body.max_proactive_per_day !== undefined
        ? { max_proactive_per_day: body.max_proactive_per_day }
        : {}),
      ...(body.heartbeat_enabled !== undefined
        ? { heartbeat_enabled: body.heartbeat_enabled }
        : {}),
      ...(body.heartbeat_checks_per_day !== undefined
        ? { heartbeat_checks_per_day: body.heartbeat_checks_per_day }
        : {}),
      ...(body.auto_approve_personality_edits !== undefined
        ? { auto_approve_personality_edits: body.auto_approve_personality_edits }
        : {}),
    });

    withImmediateTx(deps.db, () => {
      if (body.focus_mode !== undefined) {
        deps.db
          .prepare('UPDATE user_state SET focus_mode = ?, updated_at = ? WHERE id = 1')
          .run(body.focus_mode, nowIso);
      }
      if (body.locale !== undefined) {
        deps.db
          .prepare('UPDATE user_state SET locale = ?, updated_at = ? WHERE id = 1')
          .run(body.locale, nowIso);
      }
      if (body.timezone !== undefined) {
        deps.db
          .prepare('UPDATE user_state SET timezone = ?, updated_at = ? WHERE id = 1')
          .run(body.timezone, nowIso);
      }
      if (body.memory_paused !== undefined) {
        deps.db
          .prepare('UPDATE user_state SET memory_paused = ?, updated_at = ? WHERE id = 1')
          .run(body.memory_paused ? 1 : 0, nowIso);
      }
      if (body.theme_id !== undefined) {
        deps.db
          .prepare(
            `INSERT INTO system_meta (key, value, updated_at) VALUES ('theme_id', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(body.theme_id, nowIso);
      }
      if (
        body.font_scale !== undefined ||
        body.quiet_hours_enabled !== undefined ||
        body.quiet_hours_start !== undefined ||
        body.quiet_hours_end !== undefined ||
        body.proactive_reminders_enabled !== undefined ||
        body.max_proactive_per_day !== undefined ||
        body.heartbeat_enabled !== undefined ||
        body.heartbeat_checks_per_day !== undefined ||
        body.auto_approve_personality_edits !== undefined
      ) {
        deps.db
          .prepare(
            `INSERT INTO system_meta (key, value, updated_at) VALUES ('ui_prefs_v1', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(JSON.stringify(nextPrefs), nowIso);
      }
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'user_state',
        entityId: '1',
        payload: { ...body },
        createdAt: nowIso,
      });
    });
    if (body.heartbeat_enabled !== undefined || body.heartbeat_checks_per_day !== undefined) {
      deps.onHeartbeatSettingsChanged?.();
    }
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, updated_at: nowIso, ui_prefs: nextPrefs });
  });

  app.get('/api/character', (c) => c.json(loadCharacterState(deps.db)));

  app.get('/api/character/avatar/:packId/:filename', (c) => {
    const packId = c.req.param('packId');
    const filename = c.req.param('filename');
    if (
      !/^[a-z0-9_-]{1,36}$/i.test(packId) ||
      !/^[a-z0-9_.-]+\.(?:png|jpg|jpeg|webp|mp4|webm|svg)$/i.test(filename)
    ) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid avatar asset path');
    }
    const safe = resolveSafeDataPath(workspaceDataDir, `library/avatars/${packId}/${filename}`);
    if (!existsSync(safe.absPath) || !statSync(safe.absPath).isFile()) {
      throw new AiloraError('ERR_NOT_FOUND', 'Avatar asset not found');
    }
    const lower = filename.toLowerCase();
    if (lower.endsWith('.svg')) {
      const svgBytes = readFileSync(safe.absPath);
      return new Response(svgBytes, {
        status: 200,
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          'cache-control': 'no-cache',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
          'x-content-type-options': 'nosniff',
        },
      });
    }
    const mimeMap: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
    };
    const ext = extname(lower);
    return buildRangedFileResponse(
      safe.absPath,
      mimeMap[ext] ?? 'application/octet-stream',
      c.req.header('range'),
    );
  });

  app.patch('/api/character', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          display_name: z.string().min(1).max(40).optional(),
          preset_id: z.enum(['companion', 'orb', 'cat', 'bot', 'fox', 'moon']).optional(),
          restore_default_avatar: z.boolean().optional(),
          video_companion_enabled: z.boolean().optional(),
          style_note: z.string().max(400).optional(),
          locale: z.enum(['zh-CN', 'en-US']).optional(),
        })
        .strict(),
    );
    let updated = loadCharacterState(deps.db);
    if (body.restore_default_avatar) {
      updated = restoreDefaultCompanionAvatar(deps.db);
    }
    if (
      body.display_name !== undefined ||
      body.preset_id !== undefined ||
      body.video_companion_enabled !== undefined ||
      body.style_note !== undefined ||
      body.locale !== undefined
    ) {
      updated = updateCharacterState(deps.db, body);
    }
    if (body.display_name !== undefined) {
      deps.projector.syncIdentityDocs({ displayName: body.display_name });
    }
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  const ensureVaultUnlocked = () => {
    if (deps.gateway.getVaultStatus().vault_unlocked) return;
    if (!deps.ensureVaultMasterKey) {
      throw new AiloraError(
        'ERR_VAULT_LOCKED',
        'Vault is locked; set AILORA_MASTER_KEY or AILORA_SEAL_KEY_PATH and restart',
      );
    }
    deps.gateway.unlockOrInitializeVault(deps.ensureVaultMasterKey());
  };

  const modelConfigPayload = () => {
    const vaultStatus = deps.gateway.getVaultStatus();
    return {
      vault_unlocked: vaultStatus.vault_unlocked,
      configured_handles: vaultStatus.configured_handles,
      providers_v2: deps.gateway.getProvidersV2Config(),
    };
  };

  app.get('/api/models/config', (c) => {
    return c.json(modelConfigPayload());
  });

  app.put('/api/models/config', async (c) => {
    const body = await parseJsonRequest(c, ModelConfigSaveSchema);
    ensureVaultUnlocked();
    const priorProviders = deps.gateway.getProvidersV2Config().providers;
    let nextV2: ProvidersConfigV2;
    if (body.providers_v2 !== undefined) {
      nextV2 = body.providers_v2;
    } else if (body.studio !== undefined) {
      // Deprecated compatibility alias: lossless conversion (media/profiles/tiers preserved)
      // followed by the same schema + outbound validation as canonical providers_v2.
      nextV2 = synthesizeProvidersV2FromStudio(body.studio);
    } else {
      throw new AiloraError('ERR_VALIDATION', 'Model configuration payload is required');
    }
    const saved = await deps.gateway.updateProvidersV2Config(nextV2);
    const activeHandles = new Set<string>([
      ...saved.providersV2.providers.map((p) => p.credentialHandle),
      ...(saved.providersV2.mediaGeneration?.credentialHandle
        ? [saved.providersV2.mediaGeneration.credentialHandle]
        : []),
    ]);
    if (body.inline_secrets) {
      for (const [handle, secret] of Object.entries(body.inline_secrets)) {
        // Persist inline secrets only for handles that survived validation in the saved config.
        if (!activeHandles.has(handle)) continue;
        const clean = secret.trim();
        if (clean) {
          deps.gateway.setCredential(handle, clean);
        }
      }
    }
    const personalHandles = new Set(
      (
        deps.db.prepare('SELECT credential_handle FROM personal_vault_items').all() as Array<{
          credential_handle: string;
        }>
      ).map((r) => r.credential_handle),
    );
    const removedHandles: string[] = [];
    for (const prevPrv of priorProviders) {
      if (
        !activeHandles.has(prevPrv.credentialHandle) &&
        !personalHandles.has(prevPrv.credentialHandle) &&
        deps.gateway.getVaultStatus().configured_handles.includes(prevPrv.credentialHandle)
      ) {
        if (deps.gateway.deleteCredential(prevPrv.credentialHandle)) {
          removedHandles.push(prevPrv.credentialHandle);
        }
      }
    }
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'interaction',
        action: 'models.config.updated',
        targetRef: `providers:${saved.providersV2.providers.length}`,
        metadata: {
          primaryModelRef: saved.providersV2.assignments.primaryModelRef,
          providerCount: saved.providersV2.providers.length,
          ...(removedHandles.length > 0 ? { removedHandles } : {}),
        },
        timestamp: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, ...modelConfigPayload() });
  });

  app.get('/api/vault/credentials', (c) => {
    const status = deps.gateway.getVaultStatus();
    const studio = deps.gateway.getStudioConfig();
    const studioHandles = new Set(studio.profiles.map((p) => p.credentialHandle));
    if (studio.mediaGeneration?.credentialHandle) {
      studioHandles.add(studio.mediaGeneration.credentialHandle);
    }
    const KNOWN_MODEL_ALIASES = new Set(['openai', 'anthropic', 'google', 'custom', 'media_gen']);
    return c.json({
      vault_unlocked: status.vault_unlocked,
      items: status.configured_handles.map((handle) => {
        const alias = handle.replace(/^cred:\/\//, '');
        const isModel =
          handle.startsWith('cred://prof_') ||
          KNOWN_MODEL_ALIASES.has(alias) ||
          studioHandles.has(handle);
        return {
          handle,
          alias,
          kind: isModel ? ('model' as const) : ('custom' as const),
        };
      }),
    });
  });

  app.get('/api/steward/jobs', (c) => {
    const rawLimit = Number.parseInt(c.req.query('limit') ?? '50', 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, rawLimit)) : 50;
    const items = listStewardJobs(deps.db, { limit });
    return c.json({ items });
  });

  app.post('/api/steward/housekeeping', async (c) => {
    let rawBody: Record<string, unknown> = {};
    try {
      rawBody = (await c.req.json()) as Record<string, unknown>;
    } catch {
      rawBody = {};
    }
    const opts = z.object({ dry_run: z.boolean().optional() }).strict().parse(rawBody);
    const nowIso = new Date().toISOString();
    const housekeepingJob = await withStewardJob(
      deps.db,
      {
        jobType: 'housekeeping',
        dryRun: opts.dry_run === true,
        leaseMs: 15 * 60 * 1000,
        nowMs: Date.parse(nowIso),
      },
      () =>
        runNightlyHousekeeping({
          db: deps.db,
          dataDir: workspaceDataDir,
          dryRun: opts.dry_run === true,
        }),
    );
    const report = housekeepingJob.result;
    if (!report) {
      return c.json(
        { ok: false, skipped_reason: housekeepingJob.skippedReason ?? 'lease_held' },
        409,
      );
    }
    if (!report.dryRun) {
      deps.projector.syncIdentityDocs({
        displayName: loadCharacterState(deps.db).character.display_name,
      });
      const reminderJob = await withStewardJob(
        deps.db,
        {
          jobType: 'trash_reminders',
          leaseMs: 10 * 60 * 1000,
          nowMs: Date.parse(nowIso),
        },
        () =>
          createTrashExpiryReminders({
            db: deps.db,
            gate: deps.attentionGate,
            threadId: 'thread_main',
          }),
      );
      try {
        deps.projector.exportMarkdownFiles(
          workspaceDataDir,
          new Date().toISOString(),
          resolveUserTimeZone(deps.db),
        );
      } catch {
        // Hourly safety-net export will retry.
      }
      void reminderJob;
      deps.wsHub.flushPendingEvents();
    }
    return c.json({ ok: true, report });
  });

  app.get('/api/steward/route-metrics', (c) => {
    return c.json(summarizeRouteMetrics(deps.db));
  });

  app.get('/api/steward/entropy', (c) => {
    return c.json(getEntropyMetrics(deps.db, workspaceDataDir));
  });

  app.get('/api/steward/handoffs', (c) => {
    const threadId = c.req.query('thread_id') ?? 'thread_main';
    const items = new HandoffStore(deps.db).listForThread(threadId).map((item) => ({
      id: item.id,
      run_id: item.run_id,
      parent_run_id: item.parent_run_id,
      thread_id: item.thread_id,
      title: item.title,
      status: item.status,
      presentation_text: item.presentation_text,
      content_hash: item.content_hash,
      acceptance: item.acceptance,
      freshness_json: item.freshness_json,
      suggested_delivery: item.suggested_delivery,
      decision: item.decision,
      delivery_status: item.delivery_status,
      decided_at: item.decided_at,
      delivered_at: item.delivered_at,
      created_at: item.created_at,
      updated_at: item.updated_at,
    }));
    return c.json({ items });
  });

  app.get('/api/skills', (c) => {
    const steward = new SkillSteward(deps.db);
    return c.json({ items: steward.syncRegistry(workspaceDataDir) });
  });

  app.post('/api/skills/audit', async (c) => {
    const nowIso = new Date().toISOString();
    const steward = new SkillSteward(deps.db);
    const job = await withStewardJob(
      deps.db,
      {
        jobType: 'skill_audit',
        leaseMs: 10 * 60 * 1000,
        nowMs: Date.parse(nowIso),
      },
      () => steward.audit(workspaceDataDir, nowIso),
    );
    if (!job.result) {
      return c.json({ ok: false, skipped_reason: job.skippedReason ?? 'lease_held' }, 409);
    }
    return c.json(job.result);
  });

  app.post('/api/models/vault/unlock', async (c) => {
    const body = await parseJsonRequest(
      c,
      z.object({ master_key: z.string().min(16).max(512) }).strict(),
    );
    return c.json(deps.gateway.unlockOrInitializeVault(body.master_key));
  });

  app.put('/api/models/credentials', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          handle: CredentialHandleSchema,
          secret: z.string().min(1).max(2048),
        })
        .strict(),
    );
    const handles = deps.gateway.setCredential(body.handle, body.secret);
    return c.json({ ok: true, configured_handles: handles });
  });

  app.delete('/api/models/credentials/:alias', (c) => {
    const handle = CredentialHandleSchema.parse(`cred://${c.req.param('alias')}`);
    const deleted = deps.gateway.deleteCredential(handle);
    if (!deleted) {
      throw new AiloraError('ERR_NOT_FOUND', `Credential handle "${handle}" not found`);
    }
    return c.json({ ok: true, ...deps.gateway.getVaultStatus() });
  });

  type RawMcpRow = {
    id: string;
    name: string;
    transport: string;
    endpoint_or_cmd: string;
    manifest_sha256: string;
    allowlist_json: string;
    tool_policies_json: string;
    enabled: number;
    created_at: string;
    updated_at: string;
  };
  const formatMcpRow = (r: RawMcpRow) => {
    const policies = safeJsonParse<Record<string, unknown>>(r.tool_policies_json);
    return {
      ...r,
      enabled: r.enabled === 1,
      allowlist: safeJsonParse<string[]>(r.allowlist_json),
      auth_mode: typeof policies['auth_mode'] === 'string' ? policies['auth_mode'] : undefined,
      policies,
    };
  };

  app.get('/api/mcp-servers', (c) => {
    const rows = deps.db
      .prepare('SELECT * FROM mcp_servers ORDER BY created_at DESC')
      .all() as RawMcpRow[];
    return c.json({
      items: rows.map(formatMcpRow),
    });
  });

  app.post('/api/mcp-servers', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          name: z.string().min(1).max(80),
          transport: z.enum(['streamable_http', 'stdio_sandbox']).default('streamable_http'),
          endpoint_or_cmd: z.string().min(1).max(1024),
          protocol_version: z
            .string()
            .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
            .optional(),
          stateless: z.boolean().default(true),
          args: z.array(z.string().min(1).max(240)).max(32).optional(),
          allowlist: z.array(z.string().min(1).max(200)).max(24).optional(),
          auth_mode: z.enum(['none', 'surrogate_header', 'oauth2_pkce']).default('none'),
          oauth: z
            .object({
              resource_indicator: z.string().url(),
              protected_resource_metadata_url: z.string().url().optional(),
              scopes: z.array(z.string().min(1).max(120)).max(32),
              pkce_s256: z.literal(true),
            })
            .strict()
            .optional(),
          elicitation_policy: z.enum(['deny', 'approval_gated']).default('approval_gated'),
          credential_handle: CredentialHandleSchema.optional(),
          default_risk_tier: z.enum(['low', 'medium', 'high']).default('medium'),
          manifest_sha256: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .strict(),
    );
    if (body.auth_mode === 'oauth2_pkce' && !body.oauth) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'oauth configuration with pkce_s256=true is required for oauth2_pkce mode',
      );
    }
    if (body.auth_mode === 'oauth2_pkce' && body.transport !== 'streamable_http') {
      throw new AiloraError('ERR_VALIDATION', 'OAuth 2.1 PKCE is supported for HTTP MCP servers');
    }

    let derivedHosts = body.allowlist ?? [];
    if (body.transport === 'streamable_http') {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(body.endpoint_or_cmd);
      } catch {
        throw new AiloraError('ERR_VALIDATION', 'Invalid MCP HTTP endpoint URL');
      }
      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        throw new AiloraError('ERR_VALIDATION', 'MCP HTTP endpoint must use http or https');
      }
      if (derivedHosts.length === 0) {
        derivedHosts = [parsedUrl.hostname.toLowerCase()];
      }
    }

    const id = `mcp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    const manifestHash =
      body.manifest_sha256 ??
      createHash('sha256')
        .update(`${body.transport}:${body.endpoint_or_cmd}`, 'utf8')
        .digest('hex');
    const policiesJson = JSON.stringify({
      auth_mode: body.auth_mode,
      default_risk_tier: body.default_risk_tier,
      elicitation_policy: body.elicitation_policy,
      stateless: body.stateless,
      ...(body.protocol_version ? { protocol_version: body.protocol_version } : {}),
      ...(body.args && body.args.length > 0 ? { args: body.args } : {}),
      ...(body.oauth ? { oauth: body.oauth } : {}),
      ...(body.credential_handle ? { credential_handles: [body.credential_handle] } : {}),
    });

    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO mcp_servers (
             id, name, transport, endpoint_or_cmd, manifest_sha256,
             allowlist_json, tool_policies_json, enabled, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          body.name.trim(),
          body.transport,
          body.endpoint_or_cmd.trim(),
          manifestHash,
          JSON.stringify(derivedHosts),
          policiesJson,
          nowIso,
          nowIso,
        );
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'capabilities',
        action: 'mcp.server.added',
        targetRef: id,
        metadata: { name: body.name.trim(), transport: body.transport },
        timestamp: nowIso,
      });
    });

    const created = deps.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as RawMcpRow;
    return c.json(formatMcpRow(created), 201);
  });

  app.patch('/api/mcp-servers/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(
      c,
      z
        .object({
          enabled: z.boolean().optional(),
          name: z.string().min(1).max(80).optional(),
          allowlist: z.array(z.string().min(1).max(200)).max(24).optional(),
        })
        .strict(),
    );
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const existing = deps.db
        .prepare('SELECT id, name, enabled, allowlist_json FROM mcp_servers WHERE id = ?')
        .get(id) as
        { id: string; name: string; enabled: number; allowlist_json: string } | undefined;
      if (!existing) throw new AiloraError('ERR_NOT_FOUND', `MCP server "${id}" not found`);
      deps.db
        .prepare(
          'UPDATE mcp_servers SET enabled = ?, name = ?, allowlist_json = ?, updated_at = ? WHERE id = ?',
        )
        .run(
          body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled,
          body.name?.trim() ?? existing.name,
          body.allowlist ? JSON.stringify(body.allowlist) : existing.allowlist_json,
          nowIso,
          id,
        );
    });
    const updated = deps.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as RawMcpRow;
    return c.json(formatMcpRow(updated));
  });

  app.delete('/api/mcp-servers/:id', (c) => {
    const id = c.req.param('id');
    const res = deps.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
    if (res.changes === 0) throw new AiloraError('ERR_NOT_FOUND', `MCP server "${id}" not found`);
    return c.json({ ok: true, id });
  });

  app.post('/api/mcp-servers/:id/inspect', async (c) => {
    const id = c.req.param('id');
    if (!deps.mcpInspect) {
      throw new AiloraError('ERR_INTERNAL', 'MCP runtime inspection is unavailable');
    }
    const result = await deps.mcpInspect(id);
    return c.json(result);
  });

  app.post('/api/mcp-servers/:id/oauth/start', async (c) => {
    if (!deps.mcpOAuthStart) {
      throw new AiloraError('ERR_INTERNAL', 'MCP OAuth runtime is unavailable');
    }
    const body = await parseJsonRequest(c, McpOAuthStartSchema);
    const result = await deps.mcpOAuthStart(c.req.param('id'), body.redirect_uri);
    return c.json(result);
  });

  app.post('/api/mcp-servers/:id/oauth/callback', async (c) => {
    if (!deps.mcpOAuthComplete) {
      throw new AiloraError('ERR_INTERNAL', 'MCP OAuth runtime is unavailable');
    }
    const body = await parseJsonRequest(
      c,
      z
        .object({
          state: z.string().min(8).max(256),
          code: z.string().min(1).max(4096),
        })
        .strict(),
    );
    const result = await deps.mcpOAuthComplete(c.req.param('id'), body);
    appendAuditLog(deps.db, {
      actor: c.get('session')?.deviceId ?? 'user',
      plane: 'capabilities',
      action: 'mcp.oauth.completed',
      targetRef: c.req.param('id'),
      metadata: { token_handle: result.token_handle, expires_in: result.expires_in },
      timestamp: new Date().toISOString(),
    });
    return c.json(result);
  });

  app.post('/api/models/quick-setup', async (c) => {
    const body = await parseJsonRequest(c, QuickModelSetupSchema);
    const credHandle =
      body.provider === 'openai'
        ? 'cred://openai'
        : body.provider === 'anthropic'
          ? 'cred://anthropic'
          : body.provider === 'google'
            ? 'cred://google'
            : 'cred://custom';

    ensureVaultUnlocked();

    if (body.api_key && body.api_key.trim().length > 0) {
      deps.gateway.setCredential(credHandle, body.api_key.trim());
    } else if (body.base_url && body.allow_private_host) {
      if (!deps.gateway.getVaultStatus().configured_handles.includes(credHandle)) {
        deps.gateway.setCredential(credHandle, 'local-ollama');
      }
    }

    const baseUrl = body.base_url?.trim() ? body.base_url.trim() : undefined;
    const inferred = inferModelCapabilities({
      provider: body.provider,
      modelId: body.model_id.trim(),
      ...(baseUrl ? { baseUrl } : {}),
      ...(body.api_protocol !== undefined ? { apiProtocol: body.api_protocol } : {}),
    });
    const candidate = {
      provider: body.provider,
      modelId: body.model_id.trim(),
      credentialHandle: credHandle,
      ...(baseUrl ? { baseUrl } : {}),
      ...(body.allow_private_host ? { allowPrivateHost: true } : {}),
      ...(body.api_protocol !== undefined ? { apiProtocol: body.api_protocol } : {}),
      ...(body.reasoning_effort !== undefined ? { reasoningEffort: body.reasoning_effort } : {}),
      contextWindow: inferred.contextWindow,
      maxOutputTokens: inferred.maxOutputTokens,
      capabilities: inferred.capabilities,
      // Leave custom overrides empty so runtime/UI use the live catalog (effective dates and
      // peak-hour windows) instead of freezing a snapshot as a custom override.
      inputCostPer1M: 0,
      outputCostPer1M: 0,
    };
    const nextCatalog = {
      ...deps.gateway.getCatalog(),
      balanced: [candidate],
      fast_cheap: [candidate],
      deep: [candidate],
    };
    // Keep the editable studio profiles in sync with the onboarding quick-setup choice,
    // including inferred model metadata (context window / output budget / capabilities) so
    // readiness checks and worker runs use the selected model instead of stale Day-0 defaults.
    await deps.gateway.updateProvidersV2Config(
      synthesizeProvidersV2FromStudio(synthesizeStudioFromCatalog(nextCatalog)),
    );
    return c.json({ ok: true, ...modelConfigPayload() });
  });

  app.post('/api/models/test', async (c) => {
    const raw = await c.req.text();
    const parsedBody = raw.trim()
      ? safeJsonParse(raw, TestModelRequestSchema)
      : TestModelRequestSchema.parse({});
    const result = await deps.gateway.testConnection({
      profileId: parsedBody.profile_id,
      provider: parsedBody.provider,
      apiProtocol: parsedBody.api_protocol,
      modelId: parsedBody.model_id,
      credentialHandle: parsedBody.credential_handle,
      apiKey: parsedBody.api_key,
      baseUrl: parsedBody.base_url,
      allowPrivateHost: parsedBody.allow_private_host,
      reasoningEffort: parsedBody.reasoning_effort,
    });
    return c.json(result);
  });

  app.get('/api/settings/catalog', (c) => {
    return c.json(deps.gateway.getBundledCatalogInfo());
  });

  app.get('/api/personal-vault', (c) => {
    const items = deps.db
      .prepare(
        `SELECT id, name, site_url, username, credential_handle, notes, created_at, updated_at
         FROM personal_vault_items
         ORDER BY updated_at DESC`,
      )
      .all();
    return c.json({
      vault_unlocked: deps.gateway.getVaultStatus().vault_unlocked,
      items,
    });
  });

  app.post('/api/personal-vault', async (c) => {
    const body = await parseJsonRequest(c, PersonalVaultCreateSchema);
    ensureVaultUnlocked();
    const id = `pvi_${randomUUID().slice(0, 12)}`;
    const handle = `cred://pvault_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const nowIso = new Date().toISOString();

    deps.gateway.setCredential(handle, body.secret);
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO personal_vault_items (
             id, name, site_url, username, credential_handle, notes, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          body.name.trim(),
          (body.site_url ?? '').trim(),
          (body.username ?? '').trim(),
          handle,
          body.notes ? body.notes.trim() : null,
          nowIso,
          nowIso,
        );
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'vault',
        action: 'personal_vault.created',
        targetRef: id,
        metadata: { name: body.name.trim(), site_url: (body.site_url ?? '').trim() },
        timestamp: nowIso,
      });
    });

    const created = deps.db
      .prepare(
        'SELECT id, name, site_url, username, credential_handle, notes, created_at, updated_at FROM personal_vault_items WHERE id = ?',
      )
      .get(id);
    return c.json({ item: created }, 201);
  });

  app.patch('/api/personal-vault/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, PersonalVaultUpdateSchema);
    const existing = deps.db.prepare('SELECT * FROM personal_vault_items WHERE id = ?').get(id) as
      | {
          id: string;
          name: string;
          site_url: string;
          username: string;
          credential_handle: string;
          notes: string | null;
        }
      | undefined;
    if (!existing) {
      throw new AiloraError('ERR_NOT_FOUND', `Personal vault entry "${id}" not found`);
    }

    ensureVaultUnlocked();
    if (body.secret !== undefined) {
      deps.gateway.setCredential(existing.credential_handle, body.secret);
    }

    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `UPDATE personal_vault_items
           SET name = ?, site_url = ?, username = ?, notes = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          body.name !== undefined ? body.name.trim() : existing.name,
          body.site_url !== undefined ? body.site_url.trim() : existing.site_url,
          body.username !== undefined ? body.username.trim() : existing.username,
          body.notes !== undefined
            ? body.notes === null
              ? null
              : body.notes.trim()
            : existing.notes,
          nowIso,
          id,
        );
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'vault',
        action: 'personal_vault.updated',
        targetRef: id,
        metadata: { rotated_secret: body.secret !== undefined },
        timestamp: nowIso,
      });
    });

    const updated = deps.db
      .prepare(
        'SELECT id, name, site_url, username, credential_handle, notes, created_at, updated_at FROM personal_vault_items WHERE id = ?',
      )
      .get(id);
    return c.json({ item: updated });
  });

  app.delete('/api/personal-vault/:id', (c) => {
    const id = c.req.param('id');
    const existing = deps.db
      .prepare('SELECT id, credential_handle FROM personal_vault_items WHERE id = ?')
      .get(id) as { id: string; credential_handle: string } | undefined;
    if (!existing) {
      throw new AiloraError('ERR_NOT_FOUND', `Personal vault entry "${id}" not found`);
    }

    ensureVaultUnlocked();
    deps.gateway.deleteCredential(existing.credential_handle);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db.prepare('DELETE FROM personal_vault_items WHERE id = ?').run(id);
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'vault',
        action: 'personal_vault.deleted',
        targetRef: id,
        timestamp: nowIso,
      });
    });
    return c.json({ ok: true, id });
  });

  const routineScheduler = deps.scheduler ?? new RoutineScheduler(deps.db, deps.runStore);

  app.post('/api/routines/setup/:cardId/decide', async (c) => {
    const cardId = c.req.param('cardId');
    const body = await parseJsonRequest(c, RoutineSetupDecideSchema);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let createdRoutineId: string | null = null;
    let resolvedGoalId: string | null = null;
    let goalCreated = false;

    withImmediateTx(deps.db, () => {
      // Re-read the card inside BEGIN IMMEDIATE so a duplicate/concurrent decision cannot
      // create a second routine or goal.
      const card = deps.db
        .prepare(
          `SELECT id, thread_id, message_id, title, questions_json, status
           FROM interaction_cards WHERE id = ? AND card_kind = 'routine_setup'`,
        )
        .get(cardId) as
        | {
            id: string;
            thread_id: string;
            message_id: string;
            title: string;
            questions_json: string;
            status: string;
          }
        | undefined;
      if (!card) {
        throw new AiloraError('ERR_NOT_FOUND', `Routine setup card "${cardId}" not found`);
      }
      if (card.status !== 'pending') {
        throw new AiloraError('ERR_CONFLICT', 'This routine setup card was already decided');
      }
      let rawParams: unknown;
      try {
        rawParams = JSON.parse(card.questions_json);
      } catch {
        throw new AiloraError('ERR_VALIDATION', 'Malformed routine setup card payload');
      }
      const parsedParams = RoutineSetupParamsSchema.safeParse(rawParams);
      if (!parsedParams.success) {
        throw new AiloraError('ERR_VALIDATION', 'Invalid routine setup card payload');
      }
      const params = parsedParams.data;

      if (body.decision !== 'cancel') {
        const permissionMode = body.decision === 'allow_auto' ? 'auto' : 'ask';
        const created = createRoutineWithWatchGoal(deps.db, {
          threadId: card.thread_id,
          title: params.title,
          cronExpr: params.cron_expr,
          sopId: null,
          misfirePolicy: 'run_once',
          ...(params.next_run_at ? { nextRunAtIso: params.next_run_at } : {}),
          nowMs,
          goalId: params.goal_id ?? null,
          trackInWatch: params.track_in_watch === true,
          goalTitle: params.goal_title ?? params.title,
          goalSubtitle: params.goal_subtitle ?? null,
          config: {
            kind: 'agent',
            permission_mode: permissionMode,
            one_shot: params.one_shot,
            intent: params.intent,
            target_thread_id: card.thread_id,
            time_zone: params.time_zone,
            ...(params.remind_at ? { remind_at: params.remind_at } : {}),
          },
        });
        if (!created.ok) throw new AiloraError('ERR_VALIDATION', created.error);
        createdRoutineId = created.routine.id;
        resolvedGoalId = created.goalId;
        goalCreated = created.goalCreated;
      }

      const cardUpdate = deps.db
        .prepare(
          `UPDATE interaction_cards
           SET status = 'answered', resolved_at = COALESCE(resolved_at, ?), updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(nowIso, nowIso, card.id);
      if (cardUpdate.changes !== 1) {
        throw new AiloraError('ERR_CONFLICT', 'This routine setup card was already decided');
      }
      const msgRow = deps.db
        .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
        .get(card.message_id) as { content_json: string } | undefined;
      if (msgRow) {
        try {
          const parsed = JSON.parse(msgRow.content_json) as Record<string, unknown>;
          deps.db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
            JSON.stringify({
              ...parsed,
              status: 'answered',
              selected_value: body.decision,
              decided_at: nowIso,
              ...(createdRoutineId ? { routine_id: createdRoutineId } : {}),
              ...(resolvedGoalId ? { goal_id: resolvedGoalId } : {}),
            }),
            card.message_id,
          );
        } catch {
          // Leave malformed legacy card payloads untouched.
        }
      }
      appendEventLog(deps.db, {
        eventType: 'card.updated',
        entityType: 'card',
        entityId: card.id,
        payload: {
          card_id: card.id,
          message_id: card.message_id,
          thread_id: card.thread_id,
          status: 'answered',
          decision: body.decision,
          ...(createdRoutineId ? { routine_id: createdRoutineId } : {}),
          ...(resolvedGoalId ? { goal_id: resolvedGoalId } : {}),
        },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      decision: body.decision,
      routine_id: createdRoutineId,
      goal_id: resolvedGoalId,
      goal_created: goalCreated,
    });
  });

  app.get('/api/routines', (c) => {
    const rawRoutines = deps.db
      .prepare('SELECT * FROM routines WHERE paused_by IS NULL ORDER BY created_at DESC')
      .all() as unknown as RoutineRouteRow[];
    const routines = rawRoutines.map((r) => decorateRoutineRow(r));
    return c.json({
      built_in_sops: BUILT_IN_SOPS.map((s) => ({
        sop_id: s.id,
        title_zh: s.titleZh,
        title_en: s.titleEn,
        description: s.description,
      })),
      routines,
    });
  });

  app.get('/api/routines/:id/detail', (c) => {
    const id = c.req.param('id');
    const raw = deps.db.prepare('SELECT * FROM routines WHERE id = ?').get(id) as
      RoutineRouteRow | undefined;
    if (!raw) throw new AiloraError('ERR_NOT_FOUND', `Routine "${id}" not found`);
    const cfg = parseRoutineConfig(raw.config_json);
    const routine = decorateRoutineRow(raw);
    const runs = deps.db
      .prepare(
        `SELECT id, title, status, summary_md, idempotency_key, created_at, updated_at
         FROM runs
         WHERE (routine_id = ? OR idempotency_key LIKE ?)
           AND agent_role <> 'verifier'
         ORDER BY created_at DESC
         LIMIT 25`,
      )
      .all(id, `routine:${id}:%`) as Array<{
      id: string;
      title: string;
      status: string;
      summary_md: string | null;
      idempotency_key: string;
      created_at: string;
      updated_at: string;
    }>;
    const history = runs.map((r) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      summary_md: r.summary_md,
      trigger_source: r.idempotency_key.includes(':manual:') ? 'manual' : 'scheduled',
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
    return c.json({
      routine,
      config: cfg,
      history,
      hidden_by_goal: raw.paused_by === 'goal_lifecycle',
    });
  });

  app.post('/api/routines', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          title: z.string().min(1).max(100),
          cron_expr: z.string().min(3).max(64),
          sop_id: z
            .string()
            .regex(/^sop\.[a-z0-9_]+(\.[a-z0-9_]+)+$/)
            .optional(),
          kind: z.enum(['sop', 'reminder', 'agent']).optional(),
          intent: z.string().min(1).max(4000).optional(),
          permission_mode: z.enum(['auto', 'ask']).optional(),
          misfire_policy: z.enum(['skip', 'run_once']).optional(),
          delay_minutes: z.number().min(0.25).max(10080).optional(),
          goal_id: z.string().min(1).max(128).nullable().optional(),
          thread_id: z.string().min(1).max(128).optional(),
        })
        .strict(),
    );
    const userTzRow = deps.db.prepare('SELECT timezone FROM user_state WHERE id = 1').get() as
      { timezone: string } | undefined;
    const tz = userTzRow?.timezone && userTzRow.timezone !== 'local' ? userTzRow.timezone : 'UTC';
    const threadId = body.thread_id?.trim() || 'thread_main';
    const threadRow = deps.db.prepare('SELECT id FROM threads WHERE id = ?').get(threadId);
    if (!threadRow) {
      throw new AiloraError('ERR_VALIDATION', 'Target conversation was not found.');
    }
    const isOneShot = body.cron_expr.trim() === '@once' || body.delay_minutes !== undefined;
    const nextRunAtIso =
      body.delay_minutes !== undefined
        ? new Date(Date.now() + body.delay_minutes * 60_000).toISOString()
        : undefined;
    const rawSopId = body.sop_id ?? null;
    const resolvedKind =
      body.kind ??
      (rawSopId === 'sop.agent.task'
        ? 'agent'
        : rawSopId?.startsWith('sop.reminder')
          ? 'reminder'
          : 'sop');
    const resolvedSopId =
      resolvedKind === 'agent' || rawSopId === 'sop.agent.task'
        ? null
        : (rawSopId ?? 'sop.reminder.deliver');
    const createdResult = createRoutineWithWatchGoal(deps.db, {
      threadId,
      title: body.title,
      cronExpr: isOneShot ? '@once' : body.cron_expr,
      sopId: resolvedSopId,
      ...(body.misfire_policy ? { misfirePolicy: body.misfire_policy } : {}),
      ...(nextRunAtIso ? { nextRunAtIso } : {}),
      goalId: body.goal_id ?? null,
      trackInWatch: false,
      config: {
        kind: resolvedKind,
        permission_mode: body.permission_mode ?? 'auto',
        intent: body.intent ?? body.title,
        one_shot: isOneShot,
        time_zone: tz,
        ...(nextRunAtIso ? { remind_at: nextRunAtIso } : {}),
      },
    });
    if (!createdResult.ok) throw new AiloraError('ERR_VALIDATION', createdResult.error);
    deps.wsHub.flushPendingEvents();
    const created = decorateRoutineRow(createdResult.routine);
    return c.json(created, 201);
  });

  app.patch('/api/routines/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(
      c,
      z
        .object({
          enabled: z.boolean().optional(),
          permission_mode: z.enum(['auto', 'ask']).optional(),
          title: z.string().min(1).max(100).optional(),
          goal_id: z.string().min(1).max(128).nullable().optional(),
        })
        .strict()
        .refine(
          (val) =>
            val.enabled !== undefined ||
            val.permission_mode !== undefined ||
            val.title !== undefined ||
            val.goal_id !== undefined,
          { message: 'At least one updatable field is required' },
        ),
    );
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const existing = deps.db.prepare('SELECT * FROM routines WHERE id = ?').get(id) as
        | {
            id: string;
            enabled: number;
            title: string;
            config_json: string;
            thread_id: string;
            goal_id: string | null;
            paused_by: string | null;
            resume_enabled: number | null;
          }
        | undefined;
      if (!existing) {
        throw new AiloraError('ERR_NOT_FOUND', `Routine "${id}" not found`);
      }
      const parsedConfig = parseRoutineConfig(existing.config_json);
      if (body.enabled === true) {
        if (existing.paused_by === 'goal_lifecycle') {
          throw new AiloraError(
            'ERR_CONFLICT',
            'This commitment is closed with its Watch item; reopen the Watch item to restore it.',
          );
        }
        if (existing.goal_id) {
          const linkedGoal = deps.db
            .prepare('SELECT status FROM goals WHERE id = ?')
            .get(existing.goal_id) as { status: string } | undefined;
          if (linkedGoal && linkedGoal.status !== 'active') {
            throw new AiloraError(
              'ERR_CONFLICT',
              'Linked Watch item is closed; reopen it or detach the commitment before enabling.',
            );
          }
        }
      }
      const nextCfg = {
        ...parsedConfig,
        ...(body.permission_mode !== undefined ? { permission_mode: body.permission_mode } : {}),
      };
      const nextResumeEnabled =
        body.enabled === false && existing.paused_by === 'goal_lifecycle'
          ? 0
          : existing.resume_enabled;
      deps.db
        .prepare(
          'UPDATE routines SET enabled = ?, title = ?, config_json = ?, resume_enabled = ? WHERE id = ?',
        )
        .run(
          body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled,
          body.title?.trim() ?? existing.title,
          JSON.stringify(nextCfg),
          nextResumeEnabled,
          id,
        );
      if (body.goal_id !== undefined) {
        if (body.goal_id === null) {
          detachGoalFromRoutine(deps.db, id, nowIso);
        } else {
          const linked = linkRoutineToGoal(deps.db, {
            routineId: id,
            goalId: body.goal_id,
            threadId: existing.thread_id,
            nowIso,
          });
          if (!linked.ok) {
            throw new AiloraError(linked.code ?? 'ERR_VALIDATION', linked.error);
          }
        }
      }
      appendEventLog(deps.db, {
        eventType: 'routine.updated',
        entityType: 'routine',
        entityId: id,
        payload: {
          routine_id: id,
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(body.permission_mode !== undefined ? { permission_mode: body.permission_mode } : {}),
          ...(body.goal_id !== undefined ? { goal_id: body.goal_id } : {}),
          ...(body.enabled === false && existing.paused_by === 'goal_lifecycle'
            ? { resume_enabled: 0 }
            : {}),
        },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    const updated = deps.db.prepare('SELECT * FROM routines WHERE id = ?').get(id) as
      RoutineRouteRow | undefined;
    if (!updated) throw new AiloraError('ERR_NOT_FOUND', `Routine "${id}" not found`);
    return c.json(decorateRoutineRow(updated));
  });

  app.post('/api/routines/:id/trigger', (c) => {
    const id = c.req.param('id');
    const run = routineScheduler.triggerRoutineNow(id);
    deps.wsHub.flushPendingEvents();
    deps.onRunSpawned?.();
    return c.json({ run }, 201);
  });

  app.delete('/api/routines/:id', (c) => {
    const id = c.req.param('id');
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db.prepare('DELETE FROM approval_preapprovals WHERE routine_id = ?').run(id);
      const res = deps.db.prepare('DELETE FROM routines WHERE id = ?').run(id);
      if (res.changes === 0) {
        throw new AiloraError('ERR_NOT_FOUND', `Routine "${id}" not found`);
      }
      appendEventLog(deps.db, {
        eventType: 'routine.updated',
        entityType: 'routine',
        entityId: id,
        payload: { routine_id: id },
        isTombstone: true,
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true });
  });

  app.post('/api/routines/trigger', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          sop_id: z.enum(['sop.digest.daily', 'sop.review.weekly', 'sop.library.triage']),
          thread_id: z.string().min(1).optional(),
        })
        .strict(),
    );
    const sopMeta = BUILT_IN_SOPS.find((s) => s.id === body.sop_id);
    if (!sopMeta) {
      throw new AiloraError('ERR_NOT_FOUND', `SOP "${body.sop_id}" not found`);
    }
    const nowIso = new Date().toISOString();
    const spawned = deps.runStore.spawnRun(
      {
        schema_version: '1.0',
        idempotency_key: `manual:${body.sop_id}:${randomUUID()}`,
        trace_id: c.get('traceId'),
        thread_id: body.thread_id ?? 'thread_main',
        session_key: `ailora:sop:${body.sop_id}`,
        title: sopMeta.titleZh,
        intent: sopMeta.description,
        acceptance_criteria: [],
        mode: 'sop',
        sop_id: body.sop_id,
        credential_scope: [],
        constraints: {
          max_rounds: Math.max(4, sopMeta.steps.length + 2),
          max_cost_usd: sopMeta.constraints.maxCostUsd,
          timeout_ms: sopMeta.constraints.timeoutMs,
          durability: 'async',
        },
        input_refs: [],
      },
      nowIso,
    );
    deps.wsHub.flushPendingEvents();
    deps.onRunSpawned?.();
    return c.json({ run: spawned.run }, 201);
  });

  app.get('/api/backup/preview', (c) => {
    return c.json(computeBackupPreview(deps.db, workspaceDataDir));
  });

  app.post('/api/backup/export', async (c) => {
    let rawBody: Record<string, unknown> = {};
    try {
      rawBody = (await c.req.json()) as Record<string, unknown>;
    } catch {
      rawBody = {};
    }
    const parsedReq = z
      .object({
        scopes: z.array(BackupScopeSchema).min(1).max(BACKUP_SCOPES.length).optional(),
        format: z.enum(['zip', 'json', 'encrypted']).default('zip'),
        encrypt: z.boolean().optional(),
        passphrase: z.string().min(8).max(256).optional(),
      })
      .strict()
      .parse(rawBody);

    const scopes = parseBackupScopeList(parsedReq.scopes);
    const encryptedRequested = parsedReq.format === 'encrypted' || parsedReq.encrypt === true;
    if (encryptedRequested) {
      const passphrase = parsedReq.passphrase ?? process.env.AILORA_BACKUP_PASSPHRASE ?? '';
      if (passphrase.length < 8) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Encrypted backup requires a passphrase (min 8 chars) or AILORA_BACKUP_PASSPHRASE',
        );
      }
      const zipResult = exportBackupZip(deps.db, workspaceDataDir, scopes);
      const envelope = encryptBackupBuffer(zipResult.buffer, passphrase);
      return c.json({
        schema_version: '2.0',
        format: 'ailora-enc-v1',
        filename: zipResult.filename.replace(/\.zip$/, '.enc.json'),
        envelope,
      });
    }
    if (parsedReq.format === 'json') {
      const zipResult = exportBackupZip(deps.db, workspaceDataDir, scopes);
      return c.json({
        schema_version: '2.0',
        manifest: zipResult.manifest,
        zip_b64: zipResult.buffer.toString('base64'),
      });
    }

    const exported = exportBackupZip(deps.db, workspaceDataDir, scopes);
    return new Response(new Uint8Array(exported.buffer), {
      status: 200,
      headers: {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${exported.filename}"`,
        'x-ailora-backup-scopes': scopes.join(','),
        'cache-control': 'no-store',
      },
    });
  });

  app.get('/api/backup/export', (c) => {
    const rawLibRows = deps.db
      .prepare('SELECT * FROM library_items WHERE deleted_at IS NULL')
      .all() as Array<Record<string, unknown>>;
    const libraryWithContent = rawLibRows.map((row) => {
      const storagePath = typeof row['storage_path'] === 'string' ? row['storage_path'] : '';
      let contentB64: string | undefined;
      if (storagePath) {
        try {
          const safe = resolveSafeDataPath(workspaceDataDir, storagePath);
          if (existsSync(safe.absPath)) {
            const st = statSync(safe.absPath);
            if (st.isFile() && st.size <= 256 * 1024) {
              contentB64 = readFileSync(safe.absPath).toString('base64');
            }
          }
        } catch {
          // Skip missing or non-regular files cleanly
        }
      }
      return contentB64 !== undefined ? { ...row, content_b64: contentB64 } : row;
    });

    const themeMeta = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'theme_id'")
      .get() as { value: string } | undefined;
    const prefsRow = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'")
      .get() as { value: string } | undefined;

    const snapshotData = {
      threads: deps.db.prepare('SELECT * FROM threads').all(),
      messages: deps.db.prepare('SELECT * FROM messages').all(),
      sparks: deps.db.prepare('SELECT * FROM sparks').all(),
      goals: deps.db.prepare('SELECT * FROM goals').all(),
      boards: deps.db.prepare('SELECT * FROM boards WHERE deleted_at IS NULL').all(),
      library_items: libraryWithContent,
      claims: deps.db.prepare('SELECT * FROM claims').all(),
      identity_docs: deps.db.prepare('SELECT * FROM identity_docs').all(),
      routines: deps.db.prepare('SELECT * FROM routines').all(),
      character: loadCharacterState(deps.db),
      theme_id: themeMeta?.value ?? 'cotton-paper',
      ui_prefs: prefsRow ? safeJsonParse<Record<string, unknown>>(prefsRow.value) : null,
    };
    const serialized = JSON.stringify(snapshotData);
    const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');
    return c.json({
      schema_version: '1.0',
      exported_at: new Date().toISOString(),
      sha256,
      note: 'Vault encryption keys and raw API secrets reside solely in vault/vault.enc and are excluded cleanly.',
      data: snapshotData,
    });
  });

  app.post('/api/backup/restore', async (c) => {
    const dryRunQuery = c.req.query('dry_run') === 'true';
    const contentType = (c.req.header('content-type') ?? '').toLowerCase();

    if (
      contentType.includes('application/zip') ||
      contentType.includes('application/octet-stream')
    ) {
      const scopesParam = c.req.query('scopes');
      const scopes = scopesParam ? parseBackupScopeList(scopesParam) : undefined;
      const arrBuf = await c.req.arrayBuffer();
      const result = await planAndRestoreBackup(
        deps.db,
        workspaceDataDir,
        {
          format: 'zip',
          zipBuffer: Buffer.from(arrBuf),
          ...(scopes ? { scopes } : {}),
        },
        dryRunQuery,
        {
          validateModelConfig: (raw) => deps.gateway.validateModelConfigPayload(raw),
        },
      );
      if (!dryRunQuery) {
        deps.gateway.reloadModelConfig();
        deps.wsHub.flushPendingEvents();
      }
      return c.json(result);
    }

    const body = await parseJsonRequest(
      c,
      z
        .object({
          format: z.enum(['zip', 'json', 'encrypted']).optional(),
          zip_b64: z.string().min(16).max(60_000_000).optional(),
          envelope: EncryptedBackupEnvelopeSchema.optional(),
          encrypted_b64: z.string().min(16).max(90_000_000).optional(),
          passphrase: z.string().min(1).max(256).optional(),
          scopes: z.array(BackupScopeSchema).optional(),
          dry_run: z.boolean().optional(),
          schema_version: z.literal('1.0').optional(),
          data: z.record(z.unknown()).optional(),
        })
        .passthrough(),
    );
    const isDryRun = dryRunQuery || Boolean(body.dry_run);
    if (body.format === 'encrypted' || body.envelope || typeof body.encrypted_b64 === 'string') {
      let envelopeRaw: unknown = body.envelope;
      if (!envelopeRaw && typeof body.encrypted_b64 === 'string') {
        try {
          const parsed = JSON.parse(
            Buffer.from(body.encrypted_b64, 'base64').toString('utf8'),
          ) as unknown;
          envelopeRaw =
            parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'envelope' in parsed
              ? (parsed as { envelope: unknown }).envelope
              : parsed;
        } catch {
          throw new AiloraError('ERR_VALIDATION', 'encrypted_b64 must contain a JSON envelope');
        }
      }
      const passphrase = body.passphrase ?? process.env.AILORA_BACKUP_PASSPHRASE ?? '';
      const zipBuffer = decryptBackupEnvelope(envelopeRaw, passphrase);
      const result = await planAndRestoreBackup(
        deps.db,
        workspaceDataDir,
        {
          format: 'zip',
          zipBuffer,
          ...(body.scopes ? { scopes: body.scopes } : {}),
        },
        isDryRun,
        {
          validateModelConfig: (raw) => deps.gateway.validateModelConfigPayload(raw),
        },
      );
      if (!isDryRun) {
        deps.gateway.reloadModelConfig();
        deps.wsHub.flushPendingEvents();
      }
      return c.json(result);
    }
    if (body.format === 'zip' || typeof body.zip_b64 === 'string') {
      if (!body.zip_b64) {
        throw new AiloraError('ERR_VALIDATION', 'zip_b64 is required for ZIP restore');
      }
      const result = await planAndRestoreBackup(
        deps.db,
        workspaceDataDir,
        {
          format: 'zip',
          zipBuffer: Buffer.from(body.zip_b64, 'base64'),
          ...(body.scopes ? { scopes: body.scopes } : {}),
        },
        isDryRun,
        {
          validateModelConfig: (raw) => deps.gateway.validateModelConfigPayload(raw),
        },
      );
      if (!isDryRun) {
        deps.gateway.reloadModelConfig();
        deps.wsHub.flushPendingEvents();
      }
      return c.json(result);
    }

    if (!body.data) {
      throw new AiloraError('ERR_VALIDATION', 'Restore payload requires zip_b64 or data');
    }
    const result = await planAndRestoreBackup(
      deps.db,
      workspaceDataDir,
      {
        format: 'legacy_json',
        data: body.data,
        ...(body.scopes ? { scopes: body.scopes } : {}),
      },
      isDryRun,
      {
        validateModelConfig: (raw) => deps.gateway.validateModelConfigPayload(raw),
      },
    );
    if (!isDryRun) {
      deps.gateway.reloadModelConfig();
      deps.wsHub.flushPendingEvents();
    }
    return c.json(result);
  });

  app.get('/api/system/reset/preview', (c) => {
    const count = (sql: string): number =>
      Number((deps.db.prepare(sql).get() as { cnt: number }).cnt);
    const vault = deps.gateway.getVaultStatus();
    const customSkillsRoot = join(workspaceDataDir, 'workspace', 'custom-skills');
    let customSkills = 0;
    if (existsSync(customSkillsRoot)) {
      try {
        const entries = readdirSync(customSkillsRoot, { withFileTypes: true }).filter((e) =>
          e.isDirectory(),
        );
        customSkills = entries.length;
      } catch {
        customSkills = 0;
      }
    }
    const items = [
      {
        kind: 'messages',
        label: '对话与支线',
        count: count('SELECT COUNT(*) AS cnt FROM messages'),
      },
      {
        kind: 'files',
        label: '收藏与文件',
        count: count('SELECT COUNT(*) AS cnt FROM library_items'),
      },
      { kind: 'apps', label: '应用', count: count('SELECT COUNT(*) AS cnt FROM boards') },
      { kind: 'runs', label: '任务与计划', count: count('SELECT COUNT(*) AS cnt FROM runs') },
      { kind: 'memory', label: '记忆与手稿', count: count('SELECT COUNT(*) AS cnt FROM claims') },
      {
        kind: 'pending',
        label: '未决请示',
        count:
          count("SELECT COUNT(*) AS cnt FROM approvals WHERE status = 'pending'") +
          count("SELECT COUNT(*) AS cnt FROM interaction_cards WHERE status = 'pending'") +
          count("SELECT COUNT(*) AS cnt FROM personality_proposals WHERE status = 'pending'"),
      },
      {
        kind: 'trash',
        label: '回收站',
        count:
          count('SELECT COUNT(*) AS cnt FROM library_items WHERE deleted_at IS NOT NULL') +
          count('SELECT COUNT(*) AS cnt FROM boards WHERE deleted_at IS NOT NULL'),
      },
      {
        kind: 'permissions',
        label: '已记住的授权',
        count:
          count('SELECT COUNT(*) AS cnt FROM capability_grants WHERE revoked_at IS NULL') +
          count('SELECT COUNT(*) AS cnt FROM approval_preapprovals WHERE revoked_at IS NULL'),
      },
      {
        kind: 'vault',
        label: '私密凭据',
        count: count('SELECT COUNT(*) AS cnt FROM personal_vault_items'),
      },
      { kind: 'skills', label: '自定义工作手则', count: customSkills },
    ];
    return c.json({
      items,
      vault_unlocked: vault.vault_unlocked,
      configured_handles: vault.configured_handles,
      note: '重置会回到初次打开时的状态，且不可撤销。建议先导出一份备份。',
      backup_endpoint: '/api/backup/export',
    });
  });

  app.post('/api/system/reset', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          confirm: z.literal('RESET'),
          keep_models: z.boolean().default(false),
          keep_vault: z.boolean().default(false),
        })
        .strict(),
    );
    const nowIso = new Date().toISOString();

    if (!body.keep_vault && deps.gateway.getVaultStatus().vault_unlocked) {
      const vaultItems = deps.db
        .prepare('SELECT credential_handle FROM personal_vault_items')
        .all() as Array<{ credential_handle: string }>;
      for (const item of vaultItems) {
        deps.gateway.deleteCredential(item.credential_handle);
      }
    }
    if (!body.keep_models && deps.gateway.getVaultStatus().vault_unlocked) {
      const keptPersonalHandles = new Set(
        body.keep_vault
          ? (
              deps.db.prepare('SELECT credential_handle FROM personal_vault_items').all() as Array<{
                credential_handle: string;
              }>
            ).map((r) => r.credential_handle)
          : [],
      );
      for (const handle of [...deps.gateway.getVaultStatus().configured_handles]) {
        if (!keptPersonalHandles.has(handle)) {
          deps.gateway.deleteCredential(handle);
        }
      }
    }

    withImmediateTx(deps.db, () => {
      deps.db.exec(`
        DELETE FROM thread_summaries;
        DELETE FROM messages_fts;
        DELETE FROM messages;
        DELETE FROM active_streams;
        DELETE FROM interaction_cards;
        DELETE FROM router_signals;
        DELETE FROM watch_findings;
        DELETE FROM memory_dream_runs;
        DELETE FROM run_plan_steps;
        DELETE FROM run_checkpoints;
        DELETE FROM run_context;
        DELETE FROM run_incidents;
        DELETE FROM run_steps;
        DELETE FROM runs;
        DELETE FROM approvals;
        DELETE FROM capability_grants;
        DELETE FROM approval_preapprovals;
        DELETE FROM connector_policies;
        DELETE FROM attention_queue;
        DELETE FROM sparks;
        DELETE FROM goals;
        DELETE FROM boards;
        DELETE FROM library_items;
        DELETE FROM model_usage;
        DELETE FROM routines;
        DELETE FROM claims_fts;
        DELETE FROM claim_versions;
        DELETE FROM claims;
        DELETE FROM personality_proposals;
        DELETE FROM config_snapshots;
        DELETE FROM evolution_proposals;
        DELETE FROM skill_registry;
        DELETE FROM steward_jobs;
        DELETE FROM threads;
      `);
      resetCompatCutoverState(deps.db, nowIso);

      if (!body.keep_vault) {
        deps.db.prepare('DELETE FROM personal_vault_items').run();
      }

      deps.db
        .prepare(
          `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
           VALUES ('thread_main', 'main', '主线', 1, ?, ?)`,
        )
        .run(nowIso, nowIso);

      deps.db
        .prepare(
          `UPDATE user_state
           SET focus_mode = 'life', memory_paused = 0, interrupts_today = 0, updated_at = ?
           WHERE id = 1`,
        )
        .run(nowIso);

      deps.db
        .prepare(
          "DELETE FROM system_meta WHERE key IN ('character_config_v1', 'character_style_note_v1', 'ui_prefs_v1', 'theme_id', 'alignment_synthesis_v1', 'alignment_version', 'attention_feedback_v1', 'trash_reminder_muted', 'last_rem_dream_date', 'approval_policy_v1')",
        )
        .run();
      deps.db.prepare("DELETE FROM system_meta WHERE key LIKE 'turn_prompt_snapshot_v%'").run();
      if (!body.keep_models) {
        const emptyConfig = JSON.stringify({
          version: 2,
          providers: [],
          assignments: { primaryModelRef: null, media: null },
          mediaGeneration: null,
        });
        deps.db
          .prepare("DELETE FROM system_meta WHERE key IN ('llm_profiles_v1', 'llm_catalog_v1')")
          .run();
        deps.db
          .prepare(
            `INSERT INTO system_meta (key, value, updated_at) VALUES ('llm_providers_v2', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(emptyConfig, nowIso);
      }

      deps.db.prepare('DELETE FROM identity_docs').run();
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'interaction',
        action: 'system.reset',
        targetRef: 'workspace',
        metadata: { keep_models: body.keep_models, keep_vault: body.keep_vault },
        timestamp: nowIso,
      });
    });

    for (const subdir of ['library', 'tasks', 'memory', 'workspace', 'cache', 'logs']) {
      const target = join(workspaceDataDir, subdir);
      if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
      }
    }

    restoreDefaultCompanionAvatar(deps.db, nowIso);

    if (!body.keep_models) {
      deps.gateway.reloadModelConfig();
    }

    deps.projector.syncIdentityDocs({ displayName: 'Ailora' }, nowIso);
    withImmediateTx(deps.db, () => {
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'user_state',
        entityId: '1',
        payload: { reset_at: nowIso, keep_models: body.keep_models, keep_vault: body.keep_vault },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      reset_at: nowIso,
      keep_models: body.keep_models,
      keep_vault: body.keep_vault,
    });
  });

  app.get('/api/usage/summary', (c) => {
    const since = c.req.query('since');
    const range = c.req.query('range');
    const tzRow = deps.db.prepare('SELECT timezone FROM user_state WHERE id = 1').get() as
      { timezone: string } | undefined;
    const userTimeZone = tzRow?.timezone || 'UTC';
    let resolvedSince = since;
    if (!resolvedSince && range && range !== 'all') {
      const now = Date.now();
      if (range === 'today') {
        resolvedSince = startOfLocalDayIso(now, userTimeZone);
      } else if (range === '7d') {
        resolvedSince = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
      } else if (range === '30d') {
        resolvedSince = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
      }
    }
    const breakdown = deps.gateway.getUsageBreakdown(resolvedSince, userTimeZone);
    return c.json({
      range: range ?? (resolvedSince ? 'custom' : 'all'),
      items: breakdown.by_model,
      totals: breakdown.totals,
      by_plane: breakdown.by_plane,
      by_layer: breakdown.by_layer,
      daily: breakdown.daily,
      by_model: breakdown.by_model,
    });
  });

  app.get('/api/sync/events', (c) => {
    const sinceRaw = c.req.query('since_seq') ?? '0';
    const sinceSeq = Number.parseInt(sinceRaw, 10);
    const events = deps.wsHub.readEventsSince(sinceSeq);
    return c.json({ items: events, next_seq: events.at(-1)?.seq ?? sinceSeq });
  });

  // Pre-upgrade WebSocket authentication & cursor validation (rejects ?token= cleanly with 401/403)
  app.use('/ws', async (c, next) => {
    const reqUrl = new URL(c.req.url, 'http://localhost');
    const session = deps.auth.authenticateWsUpgrade({
      url: reqUrl,
      bearerToken: getBearerToken(c.req.header('authorization')),
      cookieSessionToken: getCookie(c, SESSION_COOKIE_NAME),
      originHeader: c.req.header('origin'),
      hostHeader: c.req.header('host'),
      allowedOrigins: deps.allowedOrigins,
    });
    const sinceRaw = reqUrl.searchParams.get('since_seq') ?? '0';
    const sinceSeq = Number.parseInt(sinceRaw, 10);
    deps.wsHub.readEventsSince(sinceSeq, { limit: 1 });
    c.set('session', session);
    await next();
  });

  // Multiplexed WebSocket (/ws?since_seq=N)
  app.get(
    '/ws',
    upgradeWebSocket((c) => {
      const reqUrl = new URL(c.req.url, 'http://localhost');
      const session = c.get('session');
      const sinceRaw = reqUrl.searchParams.get('since_seq') ?? '0';
      const sinceSeq = Number.parseInt(sinceRaw, 10);

      let sinkRef: WsSendSink | null = null;
      return {
        onOpen(_evt, ws) {
          sinkRef = {
            get readyState() {
              return ws.readyState;
            },
            send(data: string) {
              ws.send(data);
            },
          };
          deps.wsHub.addClient(sinkRef);

          const catchup = deps.wsHub.readEventsSince(sinceSeq);
          for (const event of catchup) {
            ws.send(JSON.stringify({ kind: 'event', event }));
          }
          ws.send(
            JSON.stringify({
              kind: 'presence.state',
              state: 'idle',
              updated_at: new Date().toISOString(),
            }),
          );
          const progressSnapshot = deps.progress?.getSnapshot();
          ws.send(
            JSON.stringify(
              progressSnapshot
                ? {
                    kind: 'progress.state',
                    state: progressSnapshot.state,
                    updated_at: progressSnapshot.updatedAt,
                    active_run_id: progressSnapshot.activeRunId,
                  }
                : deps.wsHub.getProgressFrame(),
            ),
          );
          logger.info({ device_id: session.deviceId, since_seq: sinceSeq }, 'ws.connected');
        },
        onMessage(evt, ws) {
          const raw = typeof evt.data === 'string' ? evt.data : String(evt.data);
          try {
            const msg = safeJsonParse<{ type?: string }>(raw);
            if (msg.type === 'ping') {
              ws.send(JSON.stringify({ kind: 'pong', ts: Date.now() }));
            }
          } catch {
            // Ignore malformed client heartbeats cleanly
          }
        },
        onClose() {
          if (sinkRef) {
            deps.wsHub.removeClient(sinkRef);
            sinkRef = null;
          }
        },
        onError() {
          if (sinkRef) {
            deps.wsHub.removeClient(sinkRef);
            sinkRef = null;
          }
        },
      };
    }),
  );

  // Chrome/Edge MV3 extension bridge: pairing token is verified inside the first `hello` frame.
  app.get(
    '/browser-bridge',
    upgradeWebSocket(() => {
      let tokenId: string | null = null;
      const detach = () => {
        if (tokenId && deps.browserSessionManager) {
          deps.browserSessionManager.bridge.detachConnection(tokenId);
        }
      };
      return {
        onMessage(evt, ws) {
          if (!deps.browserSessionManager) {
            ws.send(
              JSON.stringify({
                type: 'error',
                code: 'ERR_BROWSER_BRIDGE_UNAVAILABLE',
                message: 'Browser session manager is not attached',
              }),
            );
            return;
          }
          let raw: unknown;
          try {
            raw = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data));
          } catch {
            return;
          }
          if (!tokenId) {
            const hello = BrowserBridgeHelloSchema.safeParse(raw);
            if (!hello.success) {
              ws.send(
                JSON.stringify({
                  type: 'error',
                  code: 'ERR_AUTH_UNAUTHENTICATED',
                  message: 'Send a hello frame with pairing token first',
                }),
              );
              return;
            }
            const verified = deps.browserSessionManager.bridge.verifyToken(hello.data.token);
            if (!verified) {
              ws.send(
                JSON.stringify({
                  type: 'error',
                  code: 'ERR_AUTH_UNAUTHENTICATED',
                  message: 'Invalid or expired pairing token',
                }),
              );
              ws.close(1008, 'Unauthorized');
              return;
            }
            tokenId = verified;
            deps.browserSessionManager.bridge.attachConnection(tokenId, (frame) => {
              ws.send(JSON.stringify(frame));
            });
            return;
          }
          deps.browserSessionManager.bridge.handleClientFrame(tokenId, raw);
        },
        onClose: detach,
        onError: detach,
      };
    }),
  );

  // Internal loopback-only drain hook (`POST /internal/admin/drain`) — stops accepting work & flushes WAL.
  app.post('/internal/admin/drain', (c) => {
    const incoming = (
      c.env as
        | { readonly incoming?: { readonly socket?: { readonly remoteAddress?: string } } }
        | undefined
    )?.incoming;
    let loopback: boolean;
    if (incoming?.socket) {
      const rawAddr = incoming.socket.remoteAddress ?? '';
      const addr = rawAddr.startsWith('::ffff:') ? rawAddr.slice(7) : rawAddr;
      loopback = !c.req.header('x-forwarded-for') && (addr === '127.0.0.1' || addr === '::1');
    } else {
      // In-process app.request() tests have no Node socket; require an explicit loopback Host
      // and still reject forwarded headers. Live server requests always use the socket branch.
      const hostHeader = (
        c.req.header('host') ??
        (() => {
          try {
            return new URL(c.req.url).host;
          } catch {
            return '';
          }
        })()
      ).toLowerCase();
      const hostname = hostHeader.startsWith('[')
        ? hostHeader.slice(0, hostHeader.indexOf(']') + 1)
        : (hostHeader.split(':')[0] ?? '');
      loopback =
        !c.req.header('x-forwarded-for') &&
        (hostname === 'localhost' ||
          hostname === '127.0.0.1' ||
          hostname === '[::1]' ||
          hostname === '::1');
    }
    if (!loopback) {
      return c.json(
        new AiloraError('ERR_AUTH_FORBIDDEN', 'Internal drain is loopback-only').toEnvelope(
          `tr_${randomUUID()}`,
        ),
        403,
      );
    }
    draining = true;
    let checkpointed = false;
    try {
      deps.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      checkpointed = true;
    } catch {
      checkpointed = false;
    }
    setImmediate(() => deps.onDrain?.());
    return c.json({ draining: true, checkpointed, note: 'Internal drain accepted.' });
  });

  registerCheckpointRoutes(app, {
    db: deps.db,
    runStore: deps.runStore,
    approvalGate: deps.approvalGate,
    ...(deps.progress ? { progress: deps.progress } : {}),
    ...(deps.onRunResumed
      ? { onRunResumed: deps.onRunResumed }
      : deps.onApprovalDecided
        ? { onRunResumed: () => deps.onApprovalDecided?.({ status: 'approved' }) }
        : {}),
    wsHub: deps.wsHub,
  });

  if (deps.staticDir && existsSync(deps.staticDir)) {
    const rootDir = resolve(deps.staticDir);
    const mimeByExt: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.webmanifest': 'application/manifest+json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.woff2': 'font/woff2',
      '.woff': 'font/woff',
      '.mp4': 'video/mp4',
    };

    app.get('*', (c, next) => {
      if (c.req.path.startsWith('/api/') || c.req.path === '/ws' || c.req.path === '/healthz') {
        return next();
      }
      if (c.req.path.includes('\0')) {
        return c.text('Bad Request', 400);
      }

      const rel = c.req.path.replace(/^\/+/, '');
      const candidate = resolve(rootDir, rel || 'index.html');
      if (candidate !== rootDir && !candidate.startsWith(rootDir + sep)) {
        return c.text('Forbidden', 403);
      }

      let fileToServe = candidate;
      if (!existsSync(fileToServe) || statSync(fileToServe).isDirectory()) {
        if (extname(c.req.path)) {
          return c.text('Not Found', 404);
        }
        const spaIndex = join(rootDir, 'index.html');
        if (!existsSync(spaIndex)) {
          return c.text('Not Found', 404);
        }
        fileToServe = spaIndex;
      }

      const ext = extname(fileToServe).toLowerCase();
      const mime = mimeByExt[ext] ?? 'application/octet-stream';
      const isIndexOrSw =
        fileToServe.endsWith(`${sep}index.html`) ||
        fileToServe.endsWith(`${sep}sw.js`) ||
        fileToServe.endsWith(`${sep}ws-worker.js`) ||
        fileToServe.endsWith(`${sep}manifest.webmanifest`) ||
        fileToServe.endsWith(`${sep}theme-init.js`);
      const bytes = readFileSync(fileToServe);

      return new Response(bytes, {
        status: 200,
        headers: {
          'content-type': mime,
          'cache-control': isIndexOrSw
            ? 'no-cache, no-store, must-revalidate'
            : 'public, max-age=31536000, immutable',
          'cross-origin-resource-policy': 'same-origin',
        },
      });
    });
  }

  return { app, injectWebSocket };
}
