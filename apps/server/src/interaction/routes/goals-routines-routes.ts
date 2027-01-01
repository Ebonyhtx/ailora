import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  AiloraError,
  AutonomyOfferSchema,
  MAX_USER_REQUEST_CHARS,
  type AutonomyOffer,
} from '@ailora/protocol';
import { AutonomyGrantStore, ROUTINE_SETUP_PENDING_ROUTINE_ID } from '../../approval/index.js';
import {
  appendAuditLog,
  appendEventLog,
  ensureGoalWorkspace,
  refreshGoalWorkspaceReadme,
  withImmediateTx,
} from '../../db/index.js';
import {
  ROUTINE_PRESETS,
  RoutineScheduler,
  collectGoalSubtreeIds,
  createRoutineWithWatchGoal,
  deleteGoalTree,
  deriveGoalStatus,
  detachGoalFromRoutine,
  linkRoutineToGoal,
  nextEnabledRunAt,
  parseRoutineConfig,
  setGoalLifecycleStatus,
} from '../../orchestrator/index.js';
import { ATTENTION_PENDING_MAIN_DECISION_REASON } from '../../steward/index.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';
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
  readonly source_text: string | null;
  readonly source_message_id: string | null;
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
    worker_adapter: cfg.worker_adapter,
    target_agent: cfg.target_agent ?? null,
    runner_device_id: cfg.runner_device_id ?? null,
    intent: cfg.intent,
    source_text: raw.source_text ?? null,
    source_message_id: raw.source_message_id ?? null,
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
        (row.entity_type === 'goal' &&
          row.event_type === 'goal.updated' &&
          typeof payload['workspace_thread_id'] === 'string' &&
          Object.keys(payload).every(
            (key) => key === 'goal_id' || key === 'workspace_thread_id',
          )) ||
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
             AND COALESCE(suppressed_reason, '') <> ?
             AND (expires_at IS NULL OR expires_at > ?)
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(...runIds, ATTENTION_PENDING_MAIN_DECISION_REASON, nowIso) as
        GoalAttentionRecord | undefined) ?? null;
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
    intent: z.string().min(1).max(MAX_USER_REQUEST_CHARS),
    source_text: z.string().max(MAX_USER_REQUEST_CHARS).nullable().optional(),
    source_message_id: z.string().min(1).max(128).nullable().optional(),
    origin_channel: z.enum(['inbound_email']).optional(),
    goal_id: z.string().min(1).max(128).nullable(),
    time_zone: z.string().min(1).max(80),
    one_shot: z.boolean(),
    track_in_watch: z.boolean().optional(),
    goal_title: z.string().min(1).max(160).nullable().optional(),
    goal_subtitle: z.string().max(300).nullable().optional(),
    pending_goal_id: z.string().min(1).max(128).nullable().optional(),
    autonomy_offers: z.array(AutonomyOfferSchema).max(4).optional(),
    expected_recipients: z.array(z.string().min(3).max(254)).max(50).optional(),
    expected_sites: z.array(z.string().min(1).max(253)).max(50).optional(),
    worker_adapter: z.enum(['builtin', 'acp', 'a2a']).optional(),
    target_agent: z.string().min(1).max(160).nullable().optional(),
    runner_device_id: z.string().min(1).max(120).nullable().optional(),
    next_run_at: z.string().datetime({ offset: true }).optional(),
    remind_at: z.string().datetime({ offset: true }).optional(),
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
    notes_md: z.string().max(MAX_USER_REQUEST_CHARS).nullable().optional(),
    kind: z.enum(['tracker', 'goal']).optional(),
    status: z.enum(['active', 'done', 'archived']).optional(),
  })
  .strict();

export function registerGoalsRoutinesRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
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
      refreshGoalWorkspaceReadme(deps.db, id, nowIso);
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
      if (body.title !== undefined || body.subtitle !== undefined) {
        refreshGoalWorkspaceReadme(deps.db, id, nowIso);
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
      result = deleteGoalTree(deps.db, {
        goalId: id,
        nowIso,
        dataDir: deps.workspaceDataDir,
      });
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

  const routineScheduler = deps.scheduler ?? new RoutineScheduler(deps.db, deps.runStore);

  app.post('/api/routines/setup/:cardId/decide', async (c) => {
    const cardId = c.req.param('cardId');
    const body = await parseJsonRequest(c, RoutineSetupDecideSchema);
    const actorDeviceId = c.get('session').deviceId;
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
          ...(params.pending_goal_id && !params.goal_id
            ? { preferredGoalId: params.pending_goal_id }
            : {}),
          sourceText:
            params.origin_channel === 'inbound_email'
              ? null
              : (params.source_text ?? params.intent),
          sourceMessageId: params.source_message_id ?? null,
          goalTitle: params.goal_title ?? params.title,
          goalSubtitle: params.goal_subtitle ?? null,
          config: {
            kind: 'agent',
            permission_mode: permissionMode,
            ...(params.origin_channel ? { origin_channel: params.origin_channel } : {}),
            one_shot: params.one_shot,
            intent: params.intent,
            target_thread_id: card.thread_id,
            time_zone: params.time_zone,
            ...(params.remind_at ? { remind_at: params.remind_at } : {}),
            ...(params.origin_channel !== 'inbound_email' &&
            params.expected_recipients &&
            params.expected_recipients.length > 0
              ? { expected_recipients: params.expected_recipients }
              : {}),
            ...(params.origin_channel !== 'inbound_email' &&
            params.expected_sites &&
            params.expected_sites.length > 0
              ? { expected_sites: params.expected_sites }
              : {}),
            ...(params.worker_adapter ? { worker_adapter: params.worker_adapter } : {}),
            ...(params.worker_adapter &&
            params.worker_adapter !== 'builtin' &&
            params.target_agent?.trim()
              ? { target_agent: params.target_agent.trim() }
              : {}),
            ...(params.worker_adapter === 'acp' && params.runner_device_id?.trim()
              ? { runner_device_id: params.runner_device_id.trim() }
              : {}),
          },
        });
        if (!created.ok) throw new AiloraError('ERR_VALIDATION', created.error);
        createdRoutineId = created.routine.id;
        resolvedGoalId = created.goalId;
        goalCreated = created.goalCreated;
        if (
          body.decision === 'allow_auto' &&
          params.origin_channel !== 'inbound_email' &&
          params.autonomy_offers?.length
        ) {
          const grantStore = new AutonomyGrantStore(deps.db);
          for (const offer of params.autonomy_offers as readonly AutonomyOffer[]) {
            if (offer.kind === 'project' && created.goalId) {
              ensureGoalWorkspace(deps.db, { goalId: created.goalId, nowIso });
              const scope = offer.grant.scope as {
                readonly target_kind: string;
                readonly goal_id: string;
                readonly base_rel_path?: string;
              };
              const actualOffer: AutonomyOffer =
                scope.target_kind === 'goal_workspace' && scope.goal_id !== created.goalId
                  ? AutonomyOfferSchema.parse({
                      ...offer,
                      grant: {
                        ...offer.grant,
                        scope: { ...scope, goal_id: created.goalId },
                      },
                    })
                  : offer;
              grantStore.createGrantFromOffer({
                offer: actualOffer,
                sourceKind: 'routine_setup',
                sourceRef: card.id,
                actorDeviceId,
                nowMs,
              });
            } else if (offer.kind !== 'project') {
              const constraints = offer.grant.constraints as Record<string, unknown>;
              const actualOffer =
                constraints['routine_id'] === ROUTINE_SETUP_PENDING_ROUTINE_ID && createdRoutineId
                  ? AutonomyOfferSchema.parse({
                      ...offer,
                      grant: {
                        ...offer.grant,
                        constraints: {
                          ...constraints,
                          routine_id: createdRoutineId,
                        },
                      },
                    })
                  : offer;
              grantStore.createGrantFromOffer({
                offer: actualOffer,
                sourceKind: 'routine_setup',
                sourceRef: card.id,
                actorDeviceId,
                nowMs,
              });
            }
          }
        }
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
      built_in_sops: ROUTINE_PRESETS.map((s) => ({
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
          intent: z.string().min(1).max(MAX_USER_REQUEST_CHARS).optional(),
          source_text: z.string().max(MAX_USER_REQUEST_CHARS).optional(),
          source_message_id: z.string().min(1).max(128).optional(),
          permission_mode: z.enum(['auto', 'ask']).optional(),
          worker_adapter: z.enum(['builtin', 'acp', 'a2a']).optional(),
          target_agent: z.string().min(1).max(160).nullable().optional(),
          runner_device_id: z.string().min(1).max(120).nullable().optional(),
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
    const requestedAdapter = body.worker_adapter ?? 'builtin';
    const hasNonNullTargetAgent =
      typeof body.target_agent === 'string' && body.target_agent.trim().length > 0;
    const hasNonNullRunnerDevice =
      typeof body.runner_device_id === 'string' && body.runner_device_id.trim().length > 0;
    if (requestedAdapter === 'builtin' && (hasNonNullTargetAgent || hasNonNullRunnerDevice)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'target_agent and runner_device_id require worker_adapter "acp" or "a2a".',
      );
    }
    if (requestedAdapter !== 'acp' && hasNonNullRunnerDevice) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'runner_device_id is supported only when worker_adapter is "acp".',
      );
    }
    if (requestedAdapter !== 'builtin' && body.kind && body.kind !== 'agent') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'External execution backends (acp/a2a) are supported only for agent routines.',
      );
    }
    if (requestedAdapter !== 'builtin' && rawSopId && rawSopId !== 'sop.agent.task') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Built-in SOP routines cannot use an external execution backend.',
      );
    }
    const resolvedKind =
      body.kind ??
      (requestedAdapter !== 'builtin' || rawSopId === 'sop.agent.task'
        ? 'agent'
        : rawSopId?.startsWith('sop.reminder')
          ? 'reminder'
          : 'sop');
    const resolvedSopId =
      resolvedKind === 'agent' || rawSopId === 'sop.agent.task'
        ? null
        : (rawSopId ?? 'sop.reminder.deliver');
    const resolvedTargetAgent =
      requestedAdapter !== 'builtin' ? body.target_agent?.trim() || undefined : undefined;
    const resolvedRunnerDeviceId =
      requestedAdapter === 'acp' ? body.runner_device_id?.trim() || undefined : undefined;
    const createdResult = createRoutineWithWatchGoal(deps.db, {
      threadId,
      title: body.title,
      cronExpr: isOneShot ? '@once' : body.cron_expr,
      sopId: resolvedSopId,
      ...(body.misfire_policy ? { misfirePolicy: body.misfire_policy } : {}),
      ...(nextRunAtIso ? { nextRunAtIso } : {}),
      goalId: body.goal_id ?? null,
      trackInWatch: false,
      ...(body.source_text !== undefined ? { sourceText: body.source_text } : {}),
      ...(body.source_message_id !== undefined ? { sourceMessageId: body.source_message_id } : {}),
      config: {
        kind: resolvedKind,
        permission_mode: body.permission_mode ?? 'auto',
        worker_adapter: requestedAdapter,
        ...(resolvedTargetAgent ? { target_agent: resolvedTargetAgent } : {}),
        ...(resolvedRunnerDeviceId ? { runner_device_id: resolvedRunnerDeviceId } : {}),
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
          intent: z.string().min(1).max(MAX_USER_REQUEST_CHARS).optional(),
          goal_id: z.string().min(1).max(128).nullable().optional(),
          worker_adapter: z.enum(['builtin', 'acp', 'a2a']).optional(),
          target_agent: z.string().min(1).max(160).nullable().optional(),
          runner_device_id: z.string().min(1).max(120).nullable().optional(),
        })
        .strict()
        .refine(
          (val) =>
            val.enabled !== undefined ||
            val.permission_mode !== undefined ||
            val.title !== undefined ||
            val.intent !== undefined ||
            val.goal_id !== undefined ||
            val.worker_adapter !== undefined ||
            val.target_agent !== undefined ||
            val.runner_device_id !== undefined,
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
      const backendTouched =
        body.worker_adapter !== undefined ||
        body.target_agent !== undefined ||
        body.runner_device_id !== undefined;
      const isHistoricalAdapter =
        parsedConfig.worker_adapter === 'codex' ||
        parsedConfig.worker_adapter === 'claude_code' ||
        parsedConfig.worker_adapter === 'http_agent';
      if (backendTouched && isHistoricalAdapter && body.worker_adapter === undefined) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Historical routine adapter is read-only; specify worker_adapter ("builtin", "acp", or "a2a") to update it.',
        );
      }
      const nextAdapter = body.worker_adapter ?? parsedConfig.worker_adapter;
      const patchHasTargetAgent =
        typeof body.target_agent === 'string' && body.target_agent.trim().length > 0;
      const patchHasRunnerDevice =
        typeof body.runner_device_id === 'string' && body.runner_device_id.trim().length > 0;
      if (backendTouched) {
        if (nextAdapter !== 'builtin' && parsedConfig.kind !== 'agent') {
          throw new AiloraError(
            'ERR_VALIDATION',
            'External execution backends (acp/a2a) are supported only for agent routines.',
          );
        }
        if (nextAdapter === 'builtin' && (patchHasTargetAgent || patchHasRunnerDevice)) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'target_agent and runner_device_id require worker_adapter "acp" or "a2a".',
          );
        }
        if (nextAdapter !== 'acp' && patchHasRunnerDevice) {
          throw new AiloraError(
            'ERR_VALIDATION',
            'runner_device_id is supported only when worker_adapter is "acp".',
          );
        }
      }
      const adapterSwitched =
        body.worker_adapter !== undefined && body.worker_adapter !== parsedConfig.worker_adapter;
      const targetChanged =
        body.target_agent !== undefined &&
        (body.target_agent?.trim() || undefined) !== parsedConfig.target_agent;
      const nextTargetAgent =
        nextAdapter === 'builtin'
          ? undefined
          : body.target_agent !== undefined
            ? body.target_agent?.trim() || undefined
            : adapterSwitched
              ? undefined
              : parsedConfig.target_agent;
      const nextRunnerDeviceId =
        nextAdapter !== 'acp'
          ? undefined
          : body.runner_device_id !== undefined
            ? body.runner_device_id?.trim() || undefined
            : adapterSwitched || targetChanged
              ? undefined
              : parsedConfig.runner_device_id;
      const nextCfg: Record<string, unknown> = {
        ...parsedConfig,
        ...(body.permission_mode !== undefined ? { permission_mode: body.permission_mode } : {}),
        ...(body.intent !== undefined ? { intent: body.intent } : {}),
        worker_adapter: nextAdapter,
      };
      if (nextTargetAgent) nextCfg['target_agent'] = nextTargetAgent;
      else delete nextCfg['target_agent'];
      if (nextRunnerDeviceId) nextCfg['runner_device_id'] = nextRunnerDeviceId;
      else delete nextCfg['runner_device_id'];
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
          ...(body.intent !== undefined ? { intent_updated: true } : {}),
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
      deps.db
        .prepare(
          `UPDATE autonomy_grants SET revoked_at = COALESCE(revoked_at, ?)
           WHERE revoked_at IS NULL
             AND json_valid(constraints_json)
             AND json_extract(constraints_json, '$.routine_id') = ?`,
        )
        .run(nowIso, id);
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
    const preset = ROUTINE_PRESETS.find((s) => s.id === body.sop_id);
    if (!preset) {
      throw new AiloraError('ERR_NOT_FOUND', `Routine preset "${body.sop_id}" not found`);
    }
    const nowIso = new Date().toISOString();
    const spawned = deps.runStore.spawnRun(
      {
        schema_version: '1.0',
        idempotency_key: `manual:${body.sop_id}:${randomUUID()}`,
        trace_id: c.get('traceId'),
        thread_id: body.thread_id ?? 'thread_main',
        session_key: `ailora:routine:${body.sop_id}`,
        title: preset.titleZh,
        intent: preset.description,
        acceptance_criteria: [],
        mode: 'react',
        lane: 'cron',
        sop_id: body.sop_id,
        credential_scope: [],
        constraints: {
          max_rounds: 6,
          max_cost_usd: preset.constraints.maxCostUsd,
          timeout_ms: preset.constraints.timeoutMs,
          durability: 'async',
        },
        input_refs: [],
      },
      nowIso,
    );
    withImmediateTx(deps.db, () => {
      deps.db.prepare("UPDATE runs SET lane = 'cron' WHERE id = ?").run(spawned.run.id);
    });
    deps.wsHub.flushPendingEvents();
    deps.onRunSpawned?.();
    return c.json({ run: spawned.run }, 201);
  });
}
