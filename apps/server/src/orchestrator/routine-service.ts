import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, WorkerAdapterKindSchema, safeJsonParse } from '@ailora/protocol';
import { z } from 'zod';
import {
  appendEventLog,
  clearGoalSearchProjectionRows,
  deleteGoalWorkspaceResources,
  refreshGoalWorkspaceReadme,
  setGoalWorkspaceThreadsArchived,
  withImmediateTxIfNeeded,
} from '../db/index.js';

export const RoutineConfigSchema = z
  .object({
    intent: z.string().min(1).default('Scheduled routine execution'),
    kind: z.enum(['sop', 'reminder', 'agent']).default('sop'),
    permission_mode: z.enum(['auto', 'ask']).default('auto'),
    worker_adapter: WorkerAdapterKindSchema.default('builtin'),
    target_agent: z.string().min(1).max(160).optional(),
    runner_device_id: z.string().min(1).max(120).optional(),
    one_shot: z.boolean().default(false),
    target_thread_id: z.string().min(1).optional(),
    remind_at: z.string().datetime({ offset: true }).optional(),
    time_zone: z.string().min(1).optional(),
    max_rounds: z.number().int().min(1).max(24).default(8),
    max_cost_usd: z.number().min(0.01).max(10).default(0.5),
    timeout_ms: z.number().int().min(1000).max(3_600_000).default(300_000),
    credential_scope: z.array(z.string().regex(/^cred:\/\/[a-z0-9._-]+$/)).default([]),
    board_id: z.string().min(1).max(128).optional(),
    app_action_id: z.string().min(2).max(48).optional(),
    origin_channel: z.enum(['inbound_email']).optional(),
    expected_recipients: z.array(z.string().min(3).max(254)).max(50).optional(),
    expected_sites: z.array(z.string().min(1).max(253)).max(50).optional(),
  })
  .strict();

export type RoutineConfig = z.infer<typeof RoutineConfigSchema>;

export function parseRoutineConfig(configJson: string): RoutineConfig {
  try {
    const raw = safeJsonParse<Record<string, unknown>>(configJson);
    const parsed = RoutineConfigSchema.safeParse(raw);
    return parsed.success ? parsed.data : RoutineConfigSchema.parse({});
  } catch {
    return RoutineConfigSchema.parse({});
  }
}

export interface RoutineRow {
  readonly id: string;
  readonly title: string;
  readonly cron_expr: string;
  readonly sop_id: string | null;
  readonly config_json: string;
  readonly misfire_policy: 'skip' | 'run_once';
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

export interface GoalLinkRow {
  readonly id: string;
  readonly kind: string;
  readonly parent_id: string | null;
  readonly title: string;
  readonly subtitle: string | null;
  readonly status: string;
  readonly thread_id: string;
  readonly created_at: string;
  readonly updated_at: string;
}

const CRON_ALIASES: Readonly<Record<string, string>> = {
  '@hourly': '0 * * * *',
  '@daily': '0 8 * * *',
  '@weekly': '0 8 * * 1',
};

function matchesCronField(field: string, value: number, min: number, max: number): boolean {
  if (field === '*') return true;
  for (const part of field.split(',')) {
    const [rangePart, stepPart] = part.split('/');
    const step = stepPart ? Number.parseInt(stepPart, 10) : 1;
    if (!Number.isInteger(step) || step < 1) {
      throw new AiloraError('ERR_VALIDATION', `Invalid cron step "${part}"`);
    }

    if (rangePart === '*') {
      if ((value - min) % step === 0) return true;
      continue;
    }

    if (rangePart?.includes('-')) {
      const [loRaw, hiRaw] = rangePart.split('-');
      const lo = Number.parseInt(loRaw ?? '', 10);
      const hi = Number.parseInt(hiRaw ?? '', 10);
      if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
        throw new AiloraError('ERR_VALIDATION', `Invalid cron range "${part}"`);
      }
      if (value >= lo && value <= hi && (value - lo) % step === 0) return true;
      continue;
    }

    const exact = Number.parseInt(rangePart ?? '', 10);
    if (!Number.isInteger(exact) || exact < min || exact > max) {
      throw new AiloraError('ERR_VALIDATION', `Invalid cron value "${part}"`);
    }
    if (value === exact) return true;
  }
  return false;
}

function extractZonedCalendarFields(
  date: Date,
  timeZone: string,
): {
  readonly minute: number;
  readonly hour: number;
  readonly dom: number;
  readonly month: number;
  readonly dow: number;
} {
  if (!timeZone || timeZone === 'UTC' || timeZone === 'Etc/UTC') {
    return {
      minute: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      dom: date.getUTCDate(),
      month: date.getUTCMonth() + 1,
      dow: date.getUTCDay(),
    };
  }
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? '';
    const dowMap: Readonly<Record<string, number>> = {
      Sun: 0,
      Mon: 1,
      Tue: 2,
      Wed: 3,
      Thu: 4,
      Fri: 5,
      Sat: 6,
    };
    const hourRaw = Number.parseInt(get('hour'), 10);
    return {
      minute: Number.parseInt(get('minute'), 10),
      hour: hourRaw === 24 ? 0 : hourRaw,
      dom: Number.parseInt(get('day'), 10),
      month: Number.parseInt(get('month'), 10),
      dow: dowMap[get('weekday')] ?? date.getUTCDay(),
    };
  } catch {
    return {
      minute: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      dom: date.getUTCDate(),
      month: date.getUTCMonth() + 1,
      dow: date.getUTCDay(),
    };
  }
}

/**
 * Computes the next execution timestamp strictly after `afterMs` for standard 5-field cron expressions
 * (evaluated in `timeZone`, defaulting to UTC for deterministic tests) or `@once`.
 */
export function computeNextCronTimestamp(
  rawExpr: string,
  afterMs: number,
  timeZone = 'UTC',
): string {
  const trimmed = rawExpr.trim();
  if (trimmed === '@once' || trimmed === 'once') {
    return new Date(afterMs + 60_000).toISOString();
  }
  const expr = CRON_ALIASES[trimmed] ?? trimmed;
  const fields = expr.split(/\s+/);
  if (fields.length !== 5) {
    throw new AiloraError('ERR_VALIDATION', `Expected 5-field cron expression, got "${rawExpr}"`);
  }
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];

  const startMinuteMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  // Scan up to 32 days (46,080 minutes) deterministically cleanly covering @weekly/@daily/hourly.
  for (let i = 0; i < 46_080; i++) {
    const candidate = new Date(startMinuteMs + i * 60_000);
    const { minute, hour, dom, month, dow } = extractZonedCalendarFields(candidate, timeZone);

    if (
      matchesCronField(minF, minute, 0, 59) &&
      matchesCronField(hourF, hour, 0, 23) &&
      matchesCronField(domF, dom, 1, 31) &&
      matchesCronField(monF, month, 1, 12) &&
      matchesCronField(dowF, dow, 0, 6)
    ) {
      return candidate.toISOString();
    }
  }

  throw new AiloraError(
    'ERR_VALIDATION',
    `No valid execution window found within 32 days for "${rawExpr}"`,
  );
}

export interface RegisterRoutineInput {
  readonly id?: string | undefined;
  readonly threadId?: string | undefined;
  readonly title: string;
  readonly cronExpr: string;
  readonly sopId?: string | null | undefined;
  readonly misfirePolicy?: 'skip' | 'run_once' | undefined;
  readonly config?: z.input<typeof RoutineConfigSchema> | undefined;
  readonly nextRunAtIso?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly goalId?: string | null | undefined;
  readonly sourceText?: string | null | undefined;
  readonly sourceMessageId?: string | null | undefined;
}

export function getOwnedGoal(
  db: DatabaseSync,
  goalId: string,
  threadId: string,
): GoalLinkRow | undefined {
  const row = db
    .prepare('SELECT * FROM goals WHERE id = ? AND thread_id = ?')
    .get(goalId, threadId) as GoalLinkRow | undefined;
  return row;
}

export function findOrCreateWatchGoal(
  db: DatabaseSync,
  input: {
    readonly threadId: string;
    readonly title: string;
    readonly subtitle?: string | null | undefined;
    readonly nowIso: string;
    readonly preferredGoalId?: string | undefined;
  },
): { readonly goal: GoalLinkRow; readonly created: boolean } {
  return withImmediateTxIfNeeded(db, () => {
    const cleanTitle = input.title.trim();
    const existing = db
      .prepare(
        `SELECT * FROM goals
         WHERE thread_id = ? AND status = 'active' AND parent_id IS NULL AND title = ?
         ORDER BY updated_at DESC, created_at DESC
         LIMIT 1`,
      )
      .get(input.threadId, cleanTitle) as GoalLinkRow | undefined;
    if (existing) {
      const nextSubtitle = input.subtitle?.trim() ?? null;
      if (nextSubtitle && existing.subtitle === null) {
        db.prepare('UPDATE goals SET subtitle = ?, updated_at = ? WHERE id = ?').run(
          nextSubtitle,
          input.nowIso,
          existing.id,
        );
        refreshGoalWorkspaceReadme(db, existing.id, input.nowIso);
        appendEventLog(db, {
          eventType: 'goal.updated',
          entityType: 'goal',
          entityId: existing.id,
          payload: { goal_id: existing.id, title: cleanTitle, subtitle: nextSubtitle },
          createdAt: input.nowIso,
        });
        const updated = db.prepare('SELECT * FROM goals WHERE id = ?').get(existing.id) as
          GoalLinkRow | undefined;
        if (updated) return { goal: updated, created: false };
      }
      return { goal: existing, created: false };
    }

    const preferred = input.preferredGoalId?.trim();
    const id =
      preferred &&
      /^[A-Za-z0-9_-]{1,128}$/.test(preferred) &&
      !db.prepare('SELECT 1 FROM goals WHERE id = ?').get(preferred)
        ? preferred
        : `gol_${randomUUID()}`;
    db.prepare(
      `INSERT INTO goals (
         id, kind, parent_id, title, subtitle, status, thread_id, created_at, updated_at
       ) VALUES (?, 'goal', NULL, ?, ?, 'active', ?, ?, ?)`,
    ).run(
      id,
      cleanTitle,
      input.subtitle?.trim() || null,
      input.threadId,
      input.nowIso,
      input.nowIso,
    );
    refreshGoalWorkspaceReadme(db, id, input.nowIso);
    appendEventLog(db, {
      eventType: 'goal.updated',
      entityType: 'goal',
      entityId: id,
      payload: {
        goal_id: id,
        title: cleanTitle,
        subtitle: input.subtitle?.trim() || null,
        parent_id: null,
        source: 'routine',
      },
      createdAt: input.nowIso,
    });
    const created = db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as
      GoalLinkRow | undefined;
    if (!created) throw new AiloraError('ERR_TX_INVARIANT', 'Missing goal after insert');
    return { goal: created, created: true };
  });
}

/**
 * Inserts a routine row + event inside the active transaction (or opens one if needed).
 * The caller is responsible for any goal creation/linking before or after.
 */
export function insertRoutineRecord(db: DatabaseSync, input: RegisterRoutineInput): RoutineRow {
  return withImmediateTxIfNeeded(db, () => {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const config = RoutineConfigSchema.parse(input.config ?? {});
    const isOneShot = config.one_shot || input.cronExpr.trim() === '@once';
    const resolvedCronExpr = isOneShot ? '@once' : input.cronExpr.trim();
    const resolvedNextRunAt =
      input.nextRunAtIso ??
      config.remind_at ??
      computeNextCronTimestamp(resolvedCronExpr, nowMs, config.time_zone ?? 'UTC');
    const id = input.id ?? `rtn_${randomUUID()}`;
    const resolvedThreadId = input.threadId ?? config.target_thread_id ?? 'thread_main';
    const resolvedGoalId = input.goalId ?? null;
    if (resolvedGoalId) {
      const goal = getOwnedGoal(db, resolvedGoalId, resolvedThreadId);
      if (!goal) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Linked Watch item was not found in this conversation.',
        );
      }
      if (goal.status !== 'active') {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Target Watch item is closed; reopen it before attaching a commitment.',
        );
      }
    }

    const storedConfig = {
      ...config,
      one_shot: isOneShot,
    };
    let resolvedSourceMessageId = input.sourceMessageId ?? null;
    if (resolvedSourceMessageId) {
      const messageRow = db
        .prepare('SELECT thread_id FROM messages WHERE id = ?')
        .get(resolvedSourceMessageId) as { thread_id: string } | undefined;
      if (!messageRow || messageRow.thread_id !== resolvedThreadId) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Source message was not found in this conversation.',
        );
      }
    } else {
      resolvedSourceMessageId = null;
    }
    const resolvedSourceText = typeof input.sourceText === 'string' ? input.sourceText : null;

    db.prepare(
      `INSERT INTO routines (
         id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
         next_run_at, thread_id, goal_id, source_text, source_message_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.title,
      resolvedCronExpr,
      input.sopId ?? null,
      JSON.stringify(storedConfig),
      input.misfirePolicy ?? 'run_once',
      resolvedNextRunAt,
      resolvedThreadId,
      resolvedGoalId,
      resolvedSourceText,
      resolvedSourceMessageId,
      nowIso,
    );
    appendEventLog(db, {
      eventType: 'routine.updated',
      entityType: 'routine',
      entityId: id,
      payload: {
        routine_id: id,
        title: input.title,
        one_shot: isOneShot,
        ...(resolvedGoalId ? { goal_id: resolvedGoalId } : {}),
      },
      createdAt: nowIso,
    });

    const row = db.prepare('SELECT * FROM routines WHERE id = ?').get(id) as RoutineRow | undefined;
    if (!row) throw new AiloraError('ERR_TX_INVARIANT', 'Missing routine after insert');
    return row;
  });
}

export type CreateRoutineWithGoalInput = RegisterRoutineInput & {
  readonly trackInWatch?: boolean | undefined;
  readonly goalTitle?: string | undefined;
  readonly goalSubtitle?: string | null | undefined;
  readonly preferredGoalId?: string | undefined;
};

export type CreateRoutineWithGoalResult =
  | {
      readonly ok: true;
      readonly routine: RoutineRow;
      readonly goalId: string | null;
      readonly goalCreated: boolean;
    }
  | { readonly ok: false; readonly error: string };

/**
 * Atomically creates a routine and either links an explicitly supplied goal, creates/reuses
 * a Watch goal by title for tracked recurring agent work, or creates only the routine.
 */
export function createRoutineWithWatchGoal(
  db: DatabaseSync,
  input: CreateRoutineWithGoalInput,
): CreateRoutineWithGoalResult {
  return withImmediateTxIfNeeded(db, () => {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const config = RoutineConfigSchema.parse(input.config ?? {});
    const threadId = input.threadId ?? config.target_thread_id ?? 'thread_main';
    const explicitGoalId = input.goalId ?? null;
    let resolvedGoalId: string | null = null;
    let goalCreated = false;

    if (explicitGoalId) {
      const goal = getOwnedGoal(db, explicitGoalId, threadId);
      if (!goal) {
        return { ok: false, error: 'Linked Watch item was not found in this conversation.' };
      }
      if (goal.status !== 'active') {
        return {
          ok: false,
          error: 'Target Watch item is closed; reopen it before attaching a commitment.',
        };
      }
      resolvedGoalId = goal.id;
    } else if (input.trackInWatch) {
      const goalTitle = input.goalTitle?.trim() || input.title.trim();
      if (!goalTitle) {
        return { ok: false, error: 'A goal title is required to track this commitment in Watch.' };
      }
      const found = findOrCreateWatchGoal(db, {
        threadId,
        title: goalTitle,
        subtitle: input.goalSubtitle ?? null,
        nowIso,
        ...(input.preferredGoalId ? { preferredGoalId: input.preferredGoalId } : {}),
      });
      resolvedGoalId = found.goal.id;
      goalCreated = found.created;
    }

    const routine = insertRoutineRecord(db, {
      ...(input.id ? { id: input.id } : {}),
      threadId,
      title: input.title,
      cronExpr: input.cronExpr,
      sopId: input.sopId ?? null,
      ...(input.misfirePolicy ? { misfirePolicy: input.misfirePolicy } : {}),
      config: input.config,
      ...(input.nextRunAtIso ? { nextRunAtIso: input.nextRunAtIso } : {}),
      nowMs,
      goalId: resolvedGoalId,
      ...(input.sourceText !== undefined ? { sourceText: input.sourceText } : {}),
      ...(input.sourceMessageId !== undefined ? { sourceMessageId: input.sourceMessageId } : {}),
    });

    if (resolvedGoalId) {
      appendEventLog(db, {
        eventType: 'goal.updated',
        entityType: 'goal',
        entityId: resolvedGoalId,
        payload: { goal_id: resolvedGoalId, routine_id: routine.id },
        createdAt: nowIso,
      });
    }

    const freshRoutine =
      (db.prepare('SELECT * FROM routines WHERE id = ?').get(routine.id) as
        RoutineRow | undefined) ?? routine;
    return { ok: true, routine: freshRoutine, goalId: resolvedGoalId, goalCreated };
  });
}

export type LinkRoutineToGoalResult =
  | { readonly ok: true; readonly routine: RoutineRow; readonly goalId: string }
  | {
      readonly ok: false;
      readonly error: string;
      readonly code?: 'ERR_CONFLICT' | 'ERR_VALIDATION' | undefined;
    };

export function linkRoutineToGoal(
  db: DatabaseSync,
  input: {
    readonly routineId: string;
    readonly goalId: string;
    readonly threadId: string;
    readonly nowIso?: string | undefined;
  },
): LinkRoutineToGoalResult {
  return withImmediateTxIfNeeded(db, () => {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const routine = db
      .prepare('SELECT * FROM routines WHERE id = ? AND thread_id = ?')
      .get(input.routineId, input.threadId) as RoutineRow | undefined;
    if (!routine) {
      return { ok: false, error: 'Target commitment was not found in this conversation.' };
    }
    if (routine.paused_by === 'goal_lifecycle') {
      return {
        ok: false,
        code: 'ERR_CONFLICT',
        error:
          'This commitment is closed with its Watch item; reopen the Watch item before moving it.',
      };
    }
    const goal = getOwnedGoal(db, input.goalId, input.threadId);
    if (!goal) {
      return { ok: false, error: 'Linked Watch item was not found in this conversation.' };
    }
    if (goal.status !== 'active') {
      return {
        ok: false,
        error: 'Target Watch item is closed; reopen it before attaching a commitment.',
      };
    }
    if (routine.goal_id === goal.id) {
      db.prepare('UPDATE runs SET goal_id = ? WHERE routine_id = ? AND goal_id IS NULL').run(
        goal.id,
        routine.id,
      );
      return { ok: true, routine, goalId: goal.id };
    }

    const previousGoalId = routine.goal_id;
    db.prepare('UPDATE routines SET goal_id = ? WHERE id = ?').run(goal.id, routine.id);
    db.prepare('UPDATE runs SET goal_id = ? WHERE routine_id = ? AND goal_id IS NULL').run(
      goal.id,
      routine.id,
    );
    appendEventLog(db, {
      eventType: 'routine.updated',
      entityType: 'routine',
      entityId: routine.id,
      payload: {
        routine_id: routine.id,
        goal_id: goal.id,
        ...(previousGoalId ? { previous_goal_id: previousGoalId } : {}),
      },
      createdAt: nowIso,
    });
    appendEventLog(db, {
      eventType: 'goal.updated',
      entityType: 'goal',
      entityId: goal.id,
      payload: { goal_id: goal.id, routine_id: routine.id },
      createdAt: nowIso,
    });
    const updated = db.prepare('SELECT * FROM routines WHERE id = ?').get(routine.id) as
      RoutineRow | undefined;
    if (!updated) throw new AiloraError('ERR_TX_INVARIANT', 'Missing routine after link');
    return { ok: true, routine: updated, goalId: goal.id };
  });
}

export function detachGoalFromRoutine(
  db: DatabaseSync,
  routineId: string,
  nowIso = new Date().toISOString(),
): void {
  withImmediateTxIfNeeded(db, () => {
    const routine = db.prepare('SELECT * FROM routines WHERE id = ?').get(routineId) as
      RoutineRow | undefined;
    if (!routine) return;
    const wasLifecyclePaused = routine.paused_by === 'goal_lifecycle';
    if (!routine.goal_id && !wasLifecyclePaused) return;
    const previousGoalId = routine.goal_id;
    const restoredEnabled = wasLifecyclePaused
      ? routine.resume_enabled === 1
        ? 1
        : 0
      : routine.enabled;
    db.prepare(
      'UPDATE routines SET goal_id = NULL, paused_by = NULL, resume_enabled = NULL, enabled = ? WHERE id = ?',
    ).run(restoredEnabled, routineId);
    appendEventLog(db, {
      eventType: 'routine.updated',
      entityType: 'routine',
      entityId: routineId,
      payload: {
        routine_id: routineId,
        goal_id: null,
        ...(previousGoalId ? { previous_goal_id: previousGoalId } : {}),
        ...(wasLifecyclePaused ? { enabled: restoredEnabled === 1, detached_from_goal: true } : {}),
      },
      createdAt: nowIso,
    });
  });
}

/**
 * Returns every goal id in the subtree rooted at `goalId` (goals are limited to one subgoal level,
 * but the recursive CTE also repairs legacy deeper trees safely).
 */
export function collectGoalSubtreeIds(db: DatabaseSync, goalId: string): string[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE goal_tree(id) AS (
         SELECT ?
         UNION ALL
         SELECT g.id FROM goals g JOIN goal_tree t ON g.parent_id = t.id
       )
       SELECT id FROM goal_tree`,
    )
    .all(goalId) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/**
 * Hides and disables routines linked to closing/archived goals while keeping routines.goal_id.
 * Only previously enabled routines are remembered for automatic reopening (manually paused ones
 * reopen as manual-paused and stay visible). Already lifecycle-closed routines are left unchanged.
 */
export function closeRoutinesForGoals(
  db: DatabaseSync,
  input: {
    readonly goalIds: readonly string[];
    readonly nowIso: string;
    readonly reason: string;
  },
): { readonly closedRoutineIds: string[] } {
  if (input.goalIds.length === 0) return { closedRoutineIds: [] };
  return withImmediateTxIfNeeded(db, () => {
    const placeholders = input.goalIds.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT id, goal_id, enabled, paused_by, resume_enabled FROM routines
         WHERE goal_id IN (${placeholders})
         ORDER BY created_at ASC`,
      )
      .all(...input.goalIds) as Array<{
      id: string;
      goal_id: string;
      enabled: number;
      paused_by: string | null;
      resume_enabled: number | null;
    }>;
    const closedRoutineIds: string[] = [];
    for (const routine of rows) {
      if (routine.paused_by === 'goal_lifecycle') continue;
      const resumeEnabled = routine.enabled === 1 ? 1 : 0;
      db.prepare(
        "UPDATE routines SET enabled = 0, paused_by = 'goal_lifecycle', resume_enabled = ? WHERE id = ?",
      ).run(resumeEnabled, routine.id);
      closedRoutineIds.push(routine.id);
      appendEventLog(db, {
        eventType: 'routine.updated',
        entityType: 'routine',
        entityId: routine.id,
        payload: {
          routine_id: routine.id,
          goal_id: routine.goal_id,
          previous_goal_id: routine.goal_id,
          enabled: false,
          paused_reason: input.reason,
          closed_by_goal: true,
        },
        createdAt: input.nowIso,
      });
    }
    return { closedRoutineIds };
  });
}

/**
 * Restores lifecycle-closed routines for goals returning to active. Routines that were enabled
 * before closure are re-enabled; manually paused ones return as visible paused routines.
 */
export function reopenRoutinesForGoals(
  db: DatabaseSync,
  input: {
    readonly goalIds: readonly string[];
    readonly nowIso: string;
  },
): { readonly reopenedRoutineIds: string[] } {
  if (input.goalIds.length === 0) return { reopenedRoutineIds: [] };
  return withImmediateTxIfNeeded(db, () => {
    const placeholders = input.goalIds.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT r.id, r.goal_id, r.resume_enabled
         FROM routines r
         JOIN goals g ON g.id = r.goal_id
         WHERE r.goal_id IN (${placeholders})
           AND r.paused_by = 'goal_lifecycle'
           AND g.status = 'active'
         ORDER BY r.created_at ASC`,
      )
      .all(...input.goalIds) as Array<{
      id: string;
      goal_id: string;
      resume_enabled: number | null;
    }>;
    const reopenedRoutineIds: string[] = [];
    for (const routine of rows) {
      const restoredEnabled = routine.resume_enabled === 1 ? 1 : 0;
      db.prepare(
        'UPDATE routines SET enabled = ?, paused_by = NULL, resume_enabled = NULL WHERE id = ?',
      ).run(restoredEnabled, routine.id);
      reopenedRoutineIds.push(routine.id);
      appendEventLog(db, {
        eventType: 'routine.updated',
        entityType: 'routine',
        entityId: routine.id,
        payload: {
          routine_id: routine.id,
          goal_id: routine.goal_id,
          enabled: restoredEnabled === 1,
          reopened_by_goal: true,
        },
        createdAt: input.nowIso,
      });
    }
    return { reopenedRoutineIds };
  });
}

/**
 * Permanently deletes every routine linked to the goal subtree (enabled, manually paused, or
 * lifecycle-closed), revokes its scoped pre-approvals, preserves historical runs with
 * runs.routine_id set NULL, and writes routine.updated tombstones.
 */
export function deleteRoutinesForGoals(
  db: DatabaseSync,
  input: {
    readonly goalIds: readonly string[];
    readonly nowIso: string;
  },
): { readonly deletedRoutineIds: string[]; readonly deletedRoutineTitles: string[] } {
  if (input.goalIds.length === 0) return { deletedRoutineIds: [], deletedRoutineTitles: [] };
  return withImmediateTxIfNeeded(db, () => {
    const placeholders = input.goalIds.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT id, title, goal_id FROM routines
         WHERE goal_id IN (${placeholders})
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...input.goalIds) as Array<{ id: string; title: string; goal_id: string }>;
    if (rows.length === 0) return { deletedRoutineIds: [], deletedRoutineTitles: [] };
    const ids = rows.map((row) => row.id);
    const idPlaceholders = ids.map(() => '?').join(',');
    db.prepare(
      `UPDATE autonomy_grants SET revoked_at = COALESCE(revoked_at, ?)
       WHERE revoked_at IS NULL
         AND json_valid(constraints_json)
         AND json_extract(constraints_json, '$.routine_id') IN (${idPlaceholders})`,
    ).run(input.nowIso, ...ids);
    db.prepare(`UPDATE runs SET routine_id = NULL WHERE routine_id IN (${idPlaceholders})`).run(
      ...ids,
    );
    db.prepare(`DELETE FROM routines WHERE id IN (${idPlaceholders})`).run(...ids);
    for (const row of rows) {
      appendEventLog(db, {
        eventType: 'routine.updated',
        entityType: 'routine',
        entityId: row.id,
        payload: {
          routine_id: row.id,
          title: row.title,
          goal_id: row.goal_id,
          deleted_by_goal_id: row.goal_id,
        },
        isTombstone: true,
        createdAt: input.nowIso,
      });
    }
    return {
      deletedRoutineIds: ids,
      deletedRoutineTitles: rows.map((row) => row.title),
    };
  });
}

/**
 * Single canonical lifecycle transition for goals. Completing or archiving a goal hides and
 * disables linked routines across the subtree while keeping their binding; reopening restores
 * previously enabled routines and leaves manually paused ones visible.
 */
export function setGoalLifecycleStatus(
  db: DatabaseSync,
  input: {
    readonly goalId: string;
    readonly status: 'active' | 'done' | 'archived';
    readonly nowIso?: string | undefined;
  },
): {
  readonly status: string;
  readonly closedRoutineIds: string[];
  readonly reopenedRoutineIds: string[];
} {
  return withImmediateTxIfNeeded(db, () => {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const existing = db.prepare('SELECT id, status FROM goals WHERE id = ?').get(input.goalId) as
      { id: string; status: string } | undefined;
    if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Goal "${input.goalId}" not found`);
    db.prepare('UPDATE goals SET status = ?, updated_at = ? WHERE id = ?').run(
      input.status,
      nowIso,
      input.goalId,
    );
    const subtreeIds = collectGoalSubtreeIds(db, input.goalId);
    setGoalWorkspaceThreadsArchived(db, {
      goalIds: subtreeIds,
      archived: input.status !== 'active',
      nowIso,
    });
    let closedRoutineIds: string[] = [];
    let reopenedRoutineIds: string[] = [];
    if (input.status === 'done' || input.status === 'archived') {
      closedRoutineIds = closeRoutinesForGoals(db, {
        goalIds: subtreeIds,
        nowIso,
        reason: input.status === 'done' ? 'goal_completed' : 'goal_archived',
      }).closedRoutineIds;
    } else {
      reopenedRoutineIds = reopenRoutinesForGoals(db, {
        goalIds: subtreeIds,
        nowIso,
      }).reopenedRoutineIds;
    }
    appendEventLog(db, {
      eventType: 'goal.updated',
      entityType: 'goal',
      entityId: input.goalId,
      payload: {
        goal_id: input.goalId,
        status: input.status,
        ...(closedRoutineIds.length > 0 ? { closed_routine_ids: closedRoutineIds } : {}),
        ...(reopenedRoutineIds.length > 0 ? { reopened_routine_ids: reopenedRoutineIds } : {}),
      },
      createdAt: nowIso,
    });
    return { status: input.status, closedRoutineIds, reopenedRoutineIds };
  });
}

/**
 * Deletes a goal subtree together with every linked routine, revoking routine pre-approvals and
 * recording tombstone events (runs stay as history with routine_id/goal_id set NULL).
 */
export function deleteGoalTree(
  db: DatabaseSync,
  input: {
    readonly goalId: string;
    readonly nowIso?: string | undefined;
    readonly dataDir?: string | undefined;
  },
): {
  readonly goalIds: string[];
  readonly deletedRoutineIds: string[];
  readonly deletedRoutineTitles: string[];
  readonly workspaceThreadIds: string[];
  readonly reparentedRunCount: number;
  readonly clearedAppKvRows: number;
} {
  return withImmediateTxIfNeeded(db, () => {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const goalRows = db
      .prepare(
        `WITH RECURSIVE goal_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT g.id FROM goals g JOIN goal_tree t ON g.parent_id = t.id
         )
         SELECT id FROM goals WHERE id IN (SELECT id FROM goal_tree)`,
      )
      .all(input.goalId) as Array<{ id: string }>;
    if (goalRows.length === 0) {
      throw new AiloraError('ERR_NOT_FOUND', `Goal "${input.goalId}" not found`);
    }
    const goalIds = goalRows.map((row) => row.id);
    const workspaceCleanup = deleteGoalWorkspaceResources(db, {
      goalIds,
      ...(input.dataDir ? { dataDir: input.dataDir } : {}),
      nowIso,
    });
    const { deletedRoutineIds, deletedRoutineTitles } = deleteRoutinesForGoals(db, {
      goalIds,
      nowIso,
    });
    const res = db.prepare('DELETE FROM goals WHERE id = ?').run(input.goalId);
    if (res.changes === 0) {
      throw new AiloraError('ERR_NOT_FOUND', `Goal "${input.goalId}" not found`);
    }
    // Cascading deletes of goal_files/goal_workspaces re-enqueue workspace_file pending rows
    // via migration 0045 triggers; clear them now that the Goal rows are gone.
    clearGoalSearchProjectionRows(db, goalIds);
    appendEventLog(db, {
      eventType: 'goal.updated',
      entityType: 'goal',
      entityId: input.goalId,
      payload: {
        goal_id: input.goalId,
        deleted_goal_ids: goalIds,
        deleted_routine_ids: deletedRoutineIds,
        deleted_routine_titles: deletedRoutineTitles,
      },
      isTombstone: true,
      createdAt: nowIso,
    });
    return {
      goalIds,
      deletedRoutineIds,
      deletedRoutineTitles,
      workspaceThreadIds: workspaceCleanup.workspaceThreadIds,
      reparentedRunCount: workspaceCleanup.reparentedRunCount,
      clearedAppKvRows: workspaceCleanup.clearedAppKvRows,
    };
  });
}

function rewriteRoutineThreadConfig(
  rawConfigJson: string,
  fromThreadId: string,
  toThreadId: string,
): string {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawConfigJson) as unknown;
    raw =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
  } catch {
    raw = {};
  }
  if (raw['target_thread_id'] === fromThreadId) {
    raw['target_thread_id'] = toThreadId;
  }
  return JSON.stringify(raw);
}

/**
 * Reassigns goals/routines owned by a thread being deleted (and routines whose config explicitly
 * targets it) to a valid surviving thread, keeping canonical links and event logs consistent.
 * Callers normally use `thread_main`; subgoals keep their parent links because all owned goals move
 * together.
 */
export function reassignThreadOwnedGoalsAndRoutines(
  db: DatabaseSync,
  input: {
    readonly fromThreadId: string;
    readonly toThreadId: string;
    readonly nowIso?: string | undefined;
  },
): { readonly goalsMoved: number; readonly routinesMoved: number } {
  if (!input.fromThreadId || input.fromThreadId === input.toThreadId) {
    return { goalsMoved: 0, routinesMoved: 0 };
  }
  return withImmediateTxIfNeeded(db, () => {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const goals = db
      .prepare('SELECT id, title FROM goals WHERE thread_id = ?')
      .all(input.fromThreadId) as Array<{ id: string; title: string }>;
    for (const goal of goals) {
      db.prepare('UPDATE goals SET thread_id = ?, updated_at = ? WHERE id = ?').run(
        input.toThreadId,
        nowIso,
        goal.id,
      );
      appendEventLog(db, {
        eventType: 'goal.updated',
        entityType: 'goal',
        entityId: goal.id,
        payload: {
          goal_id: goal.id,
          title: goal.title,
          thread_id: input.toThreadId,
        },
        createdAt: nowIso,
      });
    }

    const routines = db
      .prepare(
        `SELECT id, config_json FROM routines
         WHERE thread_id = ?
            OR (json_valid(config_json) = 1
                AND json_extract(config_json, '$.target_thread_id') = ?)`,
      )
      .all(input.fromThreadId, input.fromThreadId) as Array<{
      id: string;
      config_json: string;
    }>;
    for (const routine of routines) {
      const nextConfig = rewriteRoutineThreadConfig(
        routine.config_json,
        input.fromThreadId,
        input.toThreadId,
      );
      db.prepare('UPDATE routines SET thread_id = ?, config_json = ? WHERE id = ?').run(
        input.toThreadId,
        nextConfig,
        routine.id,
      );
      appendEventLog(db, {
        eventType: 'routine.updated',
        entityType: 'routine',
        entityId: routine.id,
        payload: { routine_id: routine.id, thread_id: input.toThreadId },
        createdAt: nowIso,
      });
    }
    return { goalsMoved: goals.length, routinesMoved: routines.length };
  });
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

export function deriveGoalStatus(input: {
  readonly goalStatus: string;
  readonly routines: ReadonlyArray<{
    readonly enabled?: number | boolean | undefined;
    readonly cron_expr?: string | undefined;
  }>;
  readonly runs: ReadonlyArray<{ readonly status: string }>;
}): GoalDerivedStatus {
  if (input.goalStatus === 'done') return 'done';
  if (input.goalStatus === 'archived') return 'archived';
  if (input.runs.some((r) => r.status === 'running' || r.status === 'queued')) return 'running';
  if (input.runs.some((r) => r.status === 'awaiting_user')) return 'awaiting_user';
  if (input.runs.some((r) => r.status === 'awaiting_approval')) return 'awaiting_approval';
  const enabledRoutines = input.routines.filter(
    (r) => r.enabled === true || Number(r.enabled) === 1,
  );
  if (enabledRoutines.length > 0) return 'scheduled';
  if (input.routines.some((r) => (r.cron_expr ?? '').trim() !== '@once')) return 'paused';
  return 'active';
}

export function nextEnabledRunAt(
  routines: ReadonlyArray<{
    readonly enabled?: number | boolean | undefined;
    readonly next_run_at?: string | null | undefined;
  }>,
): string | null {
  const times = routines
    .filter((r) => r.enabled === true || Number(r.enabled) === 1)
    .map((r) => r.next_run_at)
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .sort();
  return times[0] ?? null;
}

/** Human-friendly Chinese cadence label for confirmation slips and chat-facing copy. */
export function describeCronScheduleZh(rawExpr: string): string {
  const trimmed = rawExpr.trim();
  if (trimmed === '@once' || trimmed === 'once') return '仅此一次';
  if (trimmed === '@hourly') return '每小时';
  if (trimmed === '@daily') return '每天 08:00';
  if (trimmed === '@weekly') return '每周一 08:00';
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) return '按期';
  const [minF = '*', hourF = '*', domF = '*', , dowF = '*'] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const pad2 = (v: string) => v.padStart(2, '0');
  const fixedTime =
    /^\d{1,2}$/.test(hourF) && /^\d{1,2}$/.test(minF) ? `${pad2(hourF)}:${pad2(minF)}` : null;
  if (minF.startsWith('*/')) {
    const step = minF.slice(2);
    return /^\d+$/.test(step) ? `每 ${step} 分钟` : '按期';
  }
  if (hourF.startsWith('*/')) {
    const step = hourF.slice(2);
    return /^\d+$/.test(step) ? `每 ${step} 小时` : '按期';
  }
  if (domF === '*' && dowF === '*') {
    return fixedTime ? `每天 ${fixedTime}` : '每天';
  }
  if (domF === '*' && dowF !== '*') {
    const names: Record<string, string> = {
      '0': '周日',
      '1': '周一',
      '2': '周二',
      '3': '周三',
      '4': '周四',
      '5': '周五',
      '6': '周六',
      '7': '周日',
    };
    const day = names[dowF] ?? `周${dowF}`;
    return fixedTime ? `每${day} ${fixedTime}` : `每${day}`;
  }
  return fixedTime ? `按期 ${fixedTime}` : '按期';
}
