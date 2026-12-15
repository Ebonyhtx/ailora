import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, safeJsonParse } from '@ailora/protocol';
import { z } from 'zod';
import { appendEventLog, withImmediateTxIfNeeded } from '../db/index.js';

export const RoutineConfigSchema = z
  .object({
    intent: z.string().min(1).default('Scheduled routine execution'),
    kind: z.enum(['sop', 'reminder', 'agent']).default('sop'),
    permission_mode: z.enum(['auto', 'ask']).default('auto'),
    worker_adapter: z.enum(['builtin', 'codex', 'claude_code', 'openclaw']).default('builtin'),
    goal_id: z.string().min(1).optional(),
    one_shot: z.boolean().default(false),
    target_thread_id: z.string().min(1).optional(),
    remind_at: z.string().datetime({ offset: true }).optional(),
    time_zone: z.string().min(1).optional(),
    max_rounds: z.number().int().min(1).max(24).default(8),
    max_cost_usd: z.number().min(0.01).max(10).default(0.5),
    timeout_ms: z.number().int().min(1000).max(3_600_000).default(300_000),
    credential_scope: z.array(z.string().regex(/^cred:\/\/[a-z0-9._-]+$/)).default([]),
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
  readonly sop_id: string;
  readonly config_json: string;
  readonly misfire_policy: 'skip' | 'run_once';
  readonly enabled: number;
  readonly next_run_at: string;
  readonly last_run_at: string | null;
  readonly last_status: string | null;
  readonly thread_id: string;
  readonly goal_id: string | null;
  readonly created_at: string;
}

export interface GoalLinkRow {
  readonly id: string;
  readonly kind: string;
  readonly parent_id: string | null;
  readonly title: string;
  readonly subtitle: string | null;
  readonly routine_id: string | null;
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
  readonly sopId: string;
  readonly misfirePolicy?: 'skip' | 'run_once' | undefined;
  readonly config?: z.input<typeof RoutineConfigSchema> | undefined;
  readonly nextRunAtIso?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly goalId?: string | null | undefined;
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

    const id = `gol_${randomUUID()}`;
    db.prepare(
      `INSERT INTO goals (
         id, kind, parent_id, title, subtitle, routine_id, status, thread_id, created_at, updated_at
       ) VALUES (?, 'goal', NULL, ?, ?, NULL, 'active', ?, ?, ?)`,
    ).run(
      id,
      cleanTitle,
      input.subtitle?.trim() || null,
      input.threadId,
      input.nowIso,
      input.nowIso,
    );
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

function writeRoutineGoalConfig(rawConfigJson: string, goalId: string | null): string {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawConfigJson) as unknown;
    raw =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
  } catch {
    raw = { ...parseRoutineConfig(rawConfigJson) };
  }
  if (goalId) {
    raw['goal_id'] = goalId;
  } else {
    delete raw['goal_id'];
  }
  return JSON.stringify(raw);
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
    const resolvedGoalId = input.goalId ?? config.goal_id ?? null;
    if (resolvedGoalId) {
      const goal = getOwnedGoal(db, resolvedGoalId, resolvedThreadId);
      if (!goal) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Linked Watch item was not found in this conversation.',
        );
      }
    }

    const storedConfig = {
      ...config,
      one_shot: isOneShot,
      ...(resolvedGoalId ? { goal_id: resolvedGoalId } : {}),
    };
    if (!resolvedGoalId) delete (storedConfig as Record<string, unknown>)['goal_id'];

    db.prepare(
      `INSERT INTO routines (
         id, title, cron_expr, sop_id, config_json, misfire_policy, enabled,
         next_run_at, thread_id, goal_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
    ).run(
      id,
      input.title,
      resolvedCronExpr,
      input.sopId,
      JSON.stringify(storedConfig),
      input.misfirePolicy ?? 'run_once',
      resolvedNextRunAt,
      resolvedThreadId,
      resolvedGoalId,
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
    const explicitGoalId = input.goalId ?? config.goal_id ?? null;
    let resolvedGoalId: string | null = null;
    let goalCreated = false;

    if (explicitGoalId) {
      const goal = getOwnedGoal(db, explicitGoalId, threadId);
      if (!goal) {
        return { ok: false, error: 'Linked Watch item was not found in this conversation.' };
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
      });
      resolvedGoalId = found.goal.id;
      goalCreated = found.created;
    }

    const routine = insertRoutineRecord(db, {
      ...(input.id ? { id: input.id } : {}),
      threadId,
      title: input.title,
      cronExpr: input.cronExpr,
      sopId: input.sopId,
      ...(input.misfirePolicy ? { misfirePolicy: input.misfirePolicy } : {}),
      config: input.config,
      ...(input.nextRunAtIso ? { nextRunAtIso: input.nextRunAtIso } : {}),
      nowMs,
      goalId: resolvedGoalId,
    });

    if (resolvedGoalId) {
      db.prepare('UPDATE goals SET routine_id = ?, updated_at = ? WHERE id = ?').run(
        routine.id,
        nowIso,
        resolvedGoalId,
      );
      appendEventLog(db, {
        eventType: 'goal.updated',
        entityType: 'goal',
        entityId: resolvedGoalId,
        payload: { goal_id: resolvedGoalId, routine_id: routine.id },
        createdAt: nowIso,
      });
      // A routine attached to an already finished/archived goal must not start running hidden.
      const linkedGoal = db.prepare('SELECT status FROM goals WHERE id = ?').get(resolvedGoalId) as
        { status: string } | undefined;
      if (linkedGoal && linkedGoal.status !== 'active') {
        pauseRoutinesLinkedToGoals(db, {
          goalIds: [resolvedGoalId],
          nowIso,
          reason: linkedGoal.status === 'done' ? 'goal_completed' : 'goal_archived',
        });
      }
    }

    return { ok: true, routine, goalId: resolvedGoalId, goalCreated };
  });
}

export type LinkRoutineToGoalResult =
  | { readonly ok: true; readonly routine: RoutineRow; readonly goalId: string }
  | { readonly ok: false; readonly error: string };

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
    const goal = getOwnedGoal(db, input.goalId, input.threadId);
    if (!goal) {
      return { ok: false, error: 'Linked Watch item was not found in this conversation.' };
    }
    if (routine.goal_id === goal.id) {
      db.prepare('UPDATE runs SET goal_id = ? WHERE routine_id = ? AND goal_id IS NULL').run(
        goal.id,
        routine.id,
      );
      if (goal.routine_id !== routine.id) {
        db.prepare('UPDATE goals SET routine_id = ?, updated_at = ? WHERE id = ?').run(
          routine.id,
          nowIso,
          goal.id,
        );
        appendEventLog(db, {
          eventType: 'goal.updated',
          entityType: 'goal',
          entityId: goal.id,
          payload: { goal_id: goal.id, routine_id: routine.id },
          createdAt: nowIso,
        });
      }
      return { ok: true, routine, goalId: goal.id };
    }

    const nextConfigJson = writeRoutineGoalConfig(routine.config_json, goal.id);
    db.prepare('UPDATE routines SET goal_id = ?, config_json = ? WHERE id = ?').run(
      goal.id,
      nextConfigJson,
      routine.id,
    );
    db.prepare('UPDATE runs SET goal_id = ? WHERE routine_id = ? AND goal_id IS NULL').run(
      goal.id,
      routine.id,
    );
    if (routine.goal_id && routine.goal_id !== goal.id) {
      // Moving a routine to another goal must clear the old goal's legacy single-routine pointer.
      const cleared = db
        .prepare(
          'UPDATE goals SET routine_id = NULL, updated_at = ? WHERE id = ? AND routine_id = ?',
        )
        .run(nowIso, routine.goal_id, routine.id);
      if (cleared.changes > 0) {
        appendEventLog(db, {
          eventType: 'goal.updated',
          entityType: 'goal',
          entityId: routine.goal_id,
          payload: { goal_id: routine.goal_id, routine_id: null },
          createdAt: nowIso,
        });
      }
    }
    db.prepare('UPDATE goals SET routine_id = ?, updated_at = ? WHERE id = ?').run(
      routine.id,
      nowIso,
      goal.id,
    );
    appendEventLog(db, {
      eventType: 'routine.updated',
      entityType: 'routine',
      entityId: routine.id,
      payload: { routine_id: routine.id, goal_id: goal.id },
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
    const nextConfigJson = writeRoutineGoalConfig(routine.config_json, null);
    if (!routine.goal_id && nextConfigJson === routine.config_json) return;
    const previousGoalId = routine.goal_id;
    db.prepare('UPDATE routines SET goal_id = NULL, config_json = ? WHERE id = ?').run(
      nextConfigJson,
      routineId,
    );
    appendEventLog(db, {
      eventType: 'routine.updated',
      entityType: 'routine',
      entityId: routineId,
      payload: { routine_id: routineId, goal_id: null },
      createdAt: nowIso,
    });
    if (previousGoalId) {
      const cleared = db
        .prepare(
          'UPDATE goals SET routine_id = NULL, updated_at = ? WHERE id = ? AND routine_id = ?',
        )
        .run(nowIso, previousGoalId, routineId);
      if (cleared.changes > 0) {
        appendEventLog(db, {
          eventType: 'goal.updated',
          entityType: 'goal',
          entityId: previousGoalId,
          payload: { goal_id: previousGoalId, routine_id: null },
          createdAt: nowIso,
        });
      }
    }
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
 * Pauses every routine linked to any goal in `goalIds` (canonical routines.goal_id, legacy
 * goals.routine_id pointer, and legacy config_json.goal_id). Returns the routines that were
 * actually enabled and switched off. Canonical links are repaired when only legacy data exists.
 */
export function pauseRoutinesLinkedToGoals(
  db: DatabaseSync,
  input: {
    readonly goalIds: readonly string[];
    readonly nowIso: string;
    readonly reason: string;
  },
): string[] {
  if (input.goalIds.length === 0) return [];
  return withImmediateTxIfNeeded(db, () => {
    const placeholders = input.goalIds.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT id, enabled, goal_id, config_json FROM routines
         WHERE goal_id IN (${placeholders})
            OR id IN (SELECT routine_id FROM goals WHERE id IN (${placeholders}) AND routine_id IS NOT NULL)
            OR (CASE WHEN json_valid(config_json) = 1
                     THEN json_extract(config_json, '$.goal_id') END) IN (${placeholders})`,
      )
      .all(...input.goalIds, ...input.goalIds, ...input.goalIds) as Array<{
      id: string;
      enabled: number;
      goal_id: string | null;
      config_json: string;
    }>;
    const paused: string[] = [];
    for (const routine of rows) {
      let legacyGoalId: string | null = null;
      try {
        const raw = JSON.parse(routine.config_json) as Record<string, unknown>;
        legacyGoalId = typeof raw['goal_id'] === 'string' ? raw['goal_id'] : null;
      } catch {
        legacyGoalId = null;
      }
      const canonicalGoalId =
        routine.goal_id ??
        (legacyGoalId && input.goalIds.includes(legacyGoalId) ? legacyGoalId : null);
      if (routine.enabled !== 1 && canonicalGoalId === routine.goal_id) continue;
      db.prepare(
        'UPDATE routines SET enabled = 0, goal_id = COALESCE(goal_id, ?) WHERE id = ?',
      ).run(canonicalGoalId, routine.id);
      if (routine.enabled === 1) paused.push(routine.id);
      appendEventLog(db, {
        eventType: 'routine.updated',
        entityType: 'routine',
        entityId: routine.id,
        payload: {
          routine_id: routine.id,
          goal_id: canonicalGoalId,
          enabled: false,
          paused_reason: input.reason,
        },
        createdAt: input.nowIso,
      });
    }
    return paused;
  });
}

/**
 * Single canonical lifecycle transition for goals. Completing or archiving a goal pauses all
 * linked routines (across the goal subtree) so background work never keeps running behind a
 * finished/archived item.
 */
export function setGoalLifecycleStatus(
  db: DatabaseSync,
  input: {
    readonly goalId: string;
    readonly status: 'active' | 'done' | 'archived';
    readonly nowIso?: string | undefined;
  },
): { readonly status: string; readonly pausedRoutineIds: string[] } {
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
    const pausedRoutineIds =
      input.status === 'done' || input.status === 'archived'
        ? pauseRoutinesLinkedToGoals(db, {
            goalIds: subtreeIds,
            nowIso,
            reason: input.status === 'done' ? 'goal_completed' : 'goal_archived',
          })
        : [];
    appendEventLog(db, {
      eventType: 'goal.updated',
      entityType: 'goal',
      entityId: input.goalId,
      payload: {
        goal_id: input.goalId,
        status: input.status,
        ...(pausedRoutineIds.length > 0 ? { paused_routine_ids: pausedRoutineIds } : {}),
      },
      createdAt: nowIso,
    });
    return { status: input.status, pausedRoutineIds };
  });
}

/**
 * Deletes a goal subtree and safely pauses + detaches every linked routine instead of silently
 * leaving orphaned routines running in the background. Returns the paused routine ids.
 */
export function deleteGoalTree(
  db: DatabaseSync,
  input: { readonly goalId: string; readonly nowIso?: string | undefined },
): { readonly goalIds: string[]; readonly pausedRoutineIds: string[] } {
  return withImmediateTxIfNeeded(db, () => {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const goalRows = db
      .prepare(
        `WITH RECURSIVE goal_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT g.id FROM goals g JOIN goal_tree t ON g.parent_id = t.id
         )
         SELECT id, routine_id FROM goals WHERE id IN (SELECT id FROM goal_tree)`,
      )
      .all(input.goalId) as Array<{ id: string; routine_id: string | null }>;
    if (goalRows.length === 0) {
      throw new AiloraError('ERR_NOT_FOUND', `Goal "${input.goalId}" not found`);
    }
    const goalIds = goalRows.map((row) => row.id);
    const placeholders = goalIds.map(() => '?').join(',');
    const linkedRoutineIds = (
      db
        .prepare(
          `SELECT id FROM routines
           WHERE goal_id IN (${placeholders})
              OR (CASE WHEN json_valid(config_json) = 1
                       THEN json_extract(config_json, '$.goal_id') END) IN (${placeholders})`,
        )
        .all(...goalIds, ...goalIds) as Array<{ id: string }>
    ).map((row) => row.id);
    for (const goalRow of goalRows) {
      if (goalRow.routine_id) linkedRoutineIds.push(goalRow.routine_id);
    }
    const uniqueRoutineIds = [...new Set(linkedRoutineIds)];
    const pausedRoutineIds: string[] = [];
    for (const routineId of uniqueRoutineIds) {
      const routine = db.prepare('SELECT id, enabled FROM routines WHERE id = ?').get(routineId) as
        { id: string; enabled: number } | undefined;
      if (!routine) continue;
      if (routine.enabled === 1) {
        pausedRoutineIds.push(routineId);
      }
      db.prepare('UPDATE routines SET enabled = 0 WHERE id = ?').run(routineId);
      detachGoalFromRoutine(db, routineId, nowIso);
      appendEventLog(db, {
        eventType: 'routine.updated',
        entityType: 'routine',
        entityId: routineId,
        payload: {
          routine_id: routineId,
          goal_id: null,
          enabled: false,
          paused_reason: 'goal_deleted',
        },
        createdAt: nowIso,
      });
    }
    const res = db.prepare('DELETE FROM goals WHERE id = ?').run(input.goalId);
    if (res.changes === 0) {
      throw new AiloraError('ERR_NOT_FOUND', `Goal "${input.goalId}" not found`);
    }
    appendEventLog(db, {
      eventType: 'goal.updated',
      entityType: 'goal',
      entityId: input.goalId,
      payload: {
        goal_id: input.goalId,
        deleted_goal_ids: goalIds,
        ...(pausedRoutineIds.length > 0 ? { paused_routine_ids: pausedRoutineIds } : {}),
      },
      isTombstone: true,
      createdAt: nowIso,
    });
    return { goalIds, pausedRoutineIds };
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
  'running' | 'awaiting_approval' | 'scheduled' | 'paused' | 'active' | 'done' | 'archived';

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
