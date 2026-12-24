import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  AppDeclaredActionsSchema,
  safeJsonParse,
  type AppDeclaredAction,
} from '@ailora/protocol';
import { appendEventLog, withImmediateTxIfNeeded } from '../db/index.js';
import {
  RoutineConfigSchema,
  computeNextCronTimestamp,
  insertRoutineRecord,
  type RoutineRow,
} from './routine-service.js';

/**
 * Source tags for deliverables published by an App action run. Scheduler-created App action
 * runs carry `board_id` in `run_context.task_meta` (click and scheduled triggers alike), with
 * the routine config as a fallback for older durable rows.
 */
export function boardSourceTagsForRun(db: DatabaseSync, runId: string): string[] {
  let boardId = '';
  const metaRow = db
    .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
    .get(runId) as { value_json: string } | undefined;
  if (metaRow) {
    try {
      const parsed = safeJsonParse<Record<string, unknown>>(metaRow.value_json);
      if (parsed && typeof parsed['board_id'] === 'string') boardId = parsed['board_id'].trim();
    } catch {
      boardId = '';
    }
  }
  if (!boardId) {
    const routineRow = db
      .prepare(
        `SELECT rt.config_json
         FROM runs r JOIN routines rt ON rt.id = r.routine_id
         WHERE r.id = ?`,
      )
      .get(runId) as { config_json: string } | undefined;
    if (routineRow) {
      try {
        const parsed = safeJsonParse<Record<string, unknown>>(routineRow.config_json);
        if (parsed && typeof parsed['board_id'] === 'string') boardId = parsed['board_id'].trim();
      } catch {
        boardId = '';
      }
    }
  }
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(boardId)) return [];
  return [`board:${boardId}`];
}

export function parseBoardDeclaredActions(configJson: string): AppDeclaredAction[] {
  try {
    const parsed = safeJsonParse<Record<string, unknown>>(configJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const candidates = parsed['actions'];
    if (candidates === undefined) return [];
    const validated = AppDeclaredActionsSchema.safeParse(candidates);
    return validated.success ? validated.data : [];
  } catch {
    return [];
  }
}

function boardOriginThread(db: DatabaseSync, boardId: string): string {
  const board = db.prepare('SELECT source_run_id FROM boards WHERE id = ?').get(boardId) as
    { source_run_id: string | null } | undefined;
  if (board?.source_run_id) {
    const run = db
      .prepare(
        `SELECT r.thread_id FROM runs r JOIN threads t ON t.id = r.thread_id
         WHERE r.id = ? AND t.kind IN ('main','branch')`,
      )
      .get(board.source_run_id) as { thread_id: string } | undefined;
    if (run) return run.thread_id;
  }
  const main = db.prepare("SELECT id FROM threads WHERE id = 'thread_main'").get();
  return main ? 'thread_main' : 'thread_main';
}

function actionRoutineFor(
  db: DatabaseSync,
  boardId: string,
  actionId: string,
): RoutineRow | undefined {
  return db
    .prepare(
      `SELECT * FROM routines
       WHERE json_valid(config_json) = 1
         AND json_extract(config_json, '$.board_id') = ?
         AND json_extract(config_json, '$.app_action_id') = ?
       ORDER BY created_at ASC LIMIT 1`,
    )
    .get(boardId, actionId) as RoutineRow | undefined;
}

function actionRoutineConfig(
  boardId: string,
  action: AppDeclaredAction,
  originThreadId: string,
): Record<string, unknown> {
  const routine = action.routine;
  const effectivePermission =
    action.required_approval_class === 'none'
      ? (routine?.permission_mode ?? 'auto')
      : // Any declaration requiring confirmation or approval must run in ask mode so an
        // unattended schedule can never consume routine pre-approvals on its behalf.
        'ask';
  return {
    intent: routine?.intent ?? action.label,
    kind: 'agent',
    permission_mode: effectivePermission,
    one_shot: action.trigger === 'click' || routine?.one_shot === true,
    target_thread_id: originThreadId,
    max_cost_usd: routine?.max_cost_usd ?? 0.5,
    ...(routine?.timeout_ms ? { timeout_ms: routine.timeout_ms } : {}),
    board_id: boardId,
    app_action_id: action.id,
  };
}

function ensureActionRoutine(
  db: DatabaseSync,
  input: {
    readonly boardId: string;
    readonly boardTitle: string;
    readonly action: AppDeclaredAction;
    readonly nowMs: number;
    readonly nowIso: string;
  },
): RoutineRow {
  const existing = actionRoutineFor(db, input.boardId, input.action.id);
  if (existing) return existing;
  const originThreadId = boardOriginThread(db, input.boardId);
  const configInput = actionRoutineConfig(input.boardId, input.action, originThreadId);
  const config = RoutineConfigSchema.parse(configInput);
  const title = (
    input.action.routine?.title ?? `${input.boardTitle} · ${input.action.label}`
  ).slice(0, 100);
  const cronExpr =
    input.action.trigger === 'schedule' ? (input.action.routine?.cron_expr ?? '@daily') : '@once';
  const created = insertRoutineRecord(db, {
    threadId: originThreadId,
    title,
    cronExpr,
    sopId: null,
    misfirePolicy: 'run_once',
    nowMs: input.nowMs,
    goalId: null,
    sourceText: input.action.routine?.intent ?? input.action.label,
    sourceMessageId: null,
    config,
  });
  if (input.action.trigger === 'click') {
    db.prepare('UPDATE routines SET enabled = 0 WHERE id = ?').run(created.id);
    return db
      .prepare('SELECT * FROM routines WHERE id = ?')
      .get(created.id) as unknown as RoutineRow;
  }
  return created;
}

export function syncBoardActionRoutines(
  db: DatabaseSync,
  input: {
    readonly boardId: string;
    readonly boardTitle: string;
    readonly actions: readonly AppDeclaredAction[];
    readonly nowMs?: number | undefined;
  },
): { readonly syncedRoutineIds: string[]; readonly removedRoutineIds: string[] } {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  return withImmediateTxIfNeeded(db, () => {
    const existingRows = db
      .prepare(
        `SELECT id, config_json FROM routines
         WHERE json_valid(config_json) = 1
           AND json_extract(config_json, '$.board_id') = ?`,
      )
      .all(input.boardId) as Array<{ id: string; config_json: string }>;
    const boardRow = db.prepare('SELECT deleted_at FROM boards WHERE id = ?').get(input.boardId) as
      { deleted_at: string | null } | undefined;
    const clearLifecyclePause = boardRow && boardRow.deleted_at === null ? 1 : 0;
    const removedRoutineIds: string[] = [];
    for (const row of existingRows) {
      let actionId = '';
      try {
        const cfg = JSON.parse(row.config_json) as { app_action_id?: unknown };
        actionId = typeof cfg.app_action_id === 'string' ? cfg.app_action_id : '';
      } catch {
        actionId = '';
      }
      const declared = input.actions.find((action) => action.id === actionId);
      if (!declared) {
        db.prepare(
          `UPDATE autonomy_grants SET revoked_at = COALESCE(revoked_at, ?)
           WHERE revoked_at IS NULL
             AND json_valid(constraints_json)
             AND json_extract(constraints_json, '$.routine_id') = ?`,
        ).run(nowIso, row.id);
        db.prepare('UPDATE runs SET routine_id = NULL WHERE routine_id = ?').run(row.id);
        db.prepare('DELETE FROM routines WHERE id = ?').run(row.id);
        removedRoutineIds.push(row.id);
        continue;
      }
      const originThreadId = boardOriginThread(db, input.boardId);
      const config = RoutineConfigSchema.parse(
        actionRoutineConfig(input.boardId, declared, originThreadId),
      );
      const title = (declared.routine?.title ?? `${input.boardTitle} · ${declared.label}`).slice(
        0,
        100,
      );
      if (declared.trigger === 'schedule') {
        const cronExpr = declared.routine?.cron_expr ?? '@daily';
        const nextRunAt = computeNextCronTimestamp(cronExpr, nowMs, config.time_zone ?? 'UTC');
        db.prepare(
          `UPDATE routines
           SET title = ?, cron_expr = ?, config_json = ?, next_run_at = ?,
               enabled = CASE
                 WHEN ? = 1 AND cron_expr = '@once' AND enabled = 0 THEN 1
                 WHEN ? = 1 AND enabled = 0 AND paused_by = 'goal_lifecycle' AND resume_enabled = 1 THEN 1
                 ELSE enabled
               END,
               paused_by = CASE WHEN ? = 1 THEN NULL ELSE paused_by END,
               resume_enabled = CASE WHEN ? = 1 THEN NULL ELSE resume_enabled END
           WHERE id = ?`,
        ).run(
          title,
          cronExpr,
          JSON.stringify({ ...config, one_shot: declared.routine?.one_shot === true }),
          nextRunAt,
          clearLifecyclePause,
          clearLifecyclePause,
          clearLifecyclePause,
          clearLifecyclePause,
          row.id,
        );
      } else {
        // Click-declared actions are materialized lazily and only fired through explicit
        // triggers; switching a previously scheduled routine to click disables its schedule.
        db.prepare(
          `UPDATE routines
           SET title = ?, cron_expr = '@once', config_json = ?, enabled = 0,
               next_run_at = ?,
               paused_by = CASE WHEN ? = 1 THEN NULL ELSE paused_by END,
               resume_enabled = CASE WHEN ? = 1 THEN NULL ELSE resume_enabled END
           WHERE id = ?`,
        ).run(
          title,
          JSON.stringify({ ...config, one_shot: true }),
          computeNextCronTimestamp('@once', nowMs, config.time_zone ?? 'UTC'),
          clearLifecyclePause,
          clearLifecyclePause,
          row.id,
        );
      }
    }
    const syncedRoutineIds: string[] = [];
    for (const action of input.actions) {
      if (action.trigger !== 'schedule') continue;
      const routine = ensureActionRoutine(db, {
        boardId: input.boardId,
        boardTitle: input.boardTitle,
        action,
        nowMs,
        nowIso,
      });
      syncedRoutineIds.push(routine.id);
    }
    return { syncedRoutineIds, removedRoutineIds };
  });
}

export function prepareBoardActionTrigger(
  db: DatabaseSync,
  input: {
    readonly boardId: string;
    readonly actionId: string;
    readonly nowMs?: number | undefined;
  },
): { readonly action: AppDeclaredAction; readonly routine: RoutineRow } {
  const board = db
    .prepare('SELECT id, title, config_json, deleted_at FROM boards WHERE id = ?')
    .get(input.boardId) as
    { id: string; title: string; config_json: string; deleted_at: string | null } | undefined;
  if (!board || board.deleted_at !== null) {
    throw new AiloraError('ERR_NOT_FOUND', `Board "${input.boardId}" not found`);
  }
  const actions = parseBoardDeclaredActions(board.config_json);
  const action = actions.find((candidate) => candidate.id === input.actionId);
  if (!action) {
    throw new AiloraError('ERR_NOT_FOUND', `Declared action "${input.actionId}" not found`);
  }
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const routine = withImmediateTxIfNeeded(db, () => {
    const ensured = ensureActionRoutine(db, {
      boardId: board.id,
      boardTitle: board.title,
      action,
      nowMs,
      nowIso,
    });
    appendEventLog(db, {
      eventType: 'board.updated',
      entityType: 'board',
      entityId: board.id,
      payload: {
        board_id: board.id,
        app_action_id: action.id,
        routine_id: ensured.id,
        action_kind: action.kind,
        trigger: action.trigger,
      },
      createdAt: nowIso,
    });
    return ensured;
  });
  return { action, routine };
}

export function clearBoardActionRoutines(db: DatabaseSync, boardId: string): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM routines
       WHERE json_valid(config_json) = 1
         AND json_extract(config_json, '$.board_id') = ?`,
    )
    .all(boardId) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}
