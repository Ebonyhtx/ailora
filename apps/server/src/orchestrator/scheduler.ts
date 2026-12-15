import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, WORKER_ADAPTER_LABELS, safeJsonParse } from '@ailora/protocol';
import { z } from 'zod';
import { appendEventLog, withImmediateTx } from '../db/index.js';
import type { RunRow, RunStore } from './checkpointer.js';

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
  const raw = safeJsonParse<Record<string, unknown>>(configJson);
  const parsed = RoutineConfigSchema.safeParse(raw);
  return parsed.success ? parsed.data : RoutineConfigSchema.parse({});
}

interface RoutineRow {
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
  readonly thread_id?: string | undefined;
  readonly created_at: string;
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

export interface RoutineTickOutcome {
  readonly routineId: string;
  readonly spawnedRun: RunRow | null;
  readonly skippedMisfire: boolean;
  readonly nextRunAt: string;
}

/**
 * Persistent SQLite lease-safe scheduler evaluating due `routines` and enforcing misfire policy.
 */
export class RoutineScheduler {
  constructor(
    private readonly db: DatabaseSync,
    private readonly store: RunStore,
  ) {}

  registerRoutine(input: {
    readonly id?: string | undefined;
    readonly threadId?: string | undefined;
    readonly title: string;
    readonly cronExpr: string;
    readonly sopId: string;
    readonly misfirePolicy?: 'skip' | 'run_once' | undefined;
    readonly config?: z.input<typeof RoutineConfigSchema> | undefined;
    readonly nextRunAtIso?: string | undefined;
    readonly nowMs?: number | undefined;
  }): RoutineRow {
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

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO routines (
             id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, thread_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        )
        .run(
          id,
          input.title,
          resolvedCronExpr,
          input.sopId,
          JSON.stringify({ ...config, one_shot: isOneShot }),
          input.misfirePolicy ?? 'run_once',
          resolvedNextRunAt,
          resolvedThreadId,
          nowIso,
        );
      appendEventLog(this.db, {
        eventType: 'routine.updated',
        entityType: 'routine',
        entityId: id,
        payload: { routine_id: id, title: input.title, one_shot: isOneShot },
        createdAt: nowIso,
      });
    });

    const row = this.db.prepare('SELECT * FROM routines WHERE id = ?').get(id) as
      RoutineRow | undefined;
    if (!row) throw new AiloraError('ERR_TX_INVARIANT', 'Missing routine after insert');
    return row;
  }

  tickDueRoutines(options: {
    readonly threadId: string;
    readonly nowMs?: number | undefined;
  }): readonly RoutineTickOutcome[] {
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const due = this.db
      .prepare(
        'SELECT * FROM routines WHERE enabled = 1 AND next_run_at <= ? ORDER BY next_run_at ASC',
      )
      .all(nowIso) as unknown as RoutineRow[];

    const outcomes: RoutineTickOutcome[] = [];

    for (const routine of due) {
      const rawCfg = safeJsonParse<Record<string, unknown>>(routine.config_json);
      const parsedCfg = RoutineConfigSchema.safeParse(rawCfg);
      if (!parsedCfg.success) {
        throw new AiloraError('ERR_VALIDATION', `Invalid routine config for "${routine.id}"`, {
          details: { issues: parsedCfg.error.issues },
        });
      }
      const cfg = parsedCfg.data;
      const isOneShot = cfg.one_shot || routine.cron_expr.trim() === '@once';
      const nextRunAt = isOneShot
        ? nowIso
        : computeNextCronTimestamp(routine.cron_expr, nowMs, cfg.time_zone ?? 'UTC');
      const dueMs = Date.parse(routine.next_run_at);
      // Treat >15 minutes behind schedule as misfire subject to misfire_policy.
      const isMisfire = Number.isFinite(dueMs) && nowMs - dueMs > 15 * 60_000;

      if (isMisfire && routine.misfire_policy === 'skip') {
        withImmediateTx(this.db, () => {
          this.db
            .prepare(
              `UPDATE routines
               SET enabled = ?, next_run_at = ?, last_run_at = ?, last_status = 'skipped_misfire'
               WHERE id = ? AND next_run_at = ?`,
            )
            .run(isOneShot ? 0 : 1, nextRunAt, nowIso, routine.id, routine.next_run_at);
          appendEventLog(this.db, {
            eventType: 'routine.updated',
            entityType: 'routine',
            entityId: routine.id,
            payload: { routine_id: routine.id, status: 'skipped_misfire' },
            createdAt: nowIso,
          });
        });
        outcomes.push({
          routineId: routine.id,
          spawnedRun: null,
          skippedMisfire: true,
          nextRunAt,
        });
        continue;
      }

      const claimChanged = withImmediateTx(this.db, () => {
        const res = this.db
          .prepare(
            `UPDATE routines
             SET enabled = ?, next_run_at = ?, last_run_at = ?, last_status = ?
             WHERE id = ? AND next_run_at = ?`,
          )
          .run(
            isOneShot ? 0 : 1,
            nextRunAt,
            nowIso,
            isOneShot ? 'completed' : 'dispatched',
            routine.id,
            routine.next_run_at,
          );
        if (res.changes === 1) {
          appendEventLog(this.db, {
            eventType: 'routine.updated',
            entityType: 'routine',
            entityId: routine.id,
            payload: {
              routine_id: routine.id,
              status: isOneShot ? 'completed' : 'dispatched',
            },
            createdAt: nowIso,
          });
        }
        return res.changes === 1;
      });

      if (!claimChanged) {
        continue;
      }

      const spawned = this.spawnRunForRoutine(
        routine,
        cfg,
        routine.next_run_at,
        nowIso,
        options.threadId,
      );

      outcomes.push({
        routineId: routine.id,
        spawnedRun: spawned,
        skippedMisfire: false,
        nextRunAt,
      });
    }

    return outcomes;
  }

  /**
   * Manually triggers any configured routine immediately without altering its cron next_run_at.
   */
  triggerRoutineNow(
    routineId: string,
    options: {
      readonly threadId?: string | undefined;
      readonly nowMs?: number | undefined;
    } = {},
  ): RunRow {
    const routine = this.db.prepare('SELECT * FROM routines WHERE id = ?').get(routineId) as
      RoutineRow | undefined;
    if (!routine) {
      throw new AiloraError('ERR_NOT_FOUND', `Routine "${routineId}" not found`);
    }
    const cfg = parseRoutineConfig(routine.config_json);
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    withImmediateTx(this.db, () => {
      this.db
        .prepare("UPDATE routines SET last_run_at = ?, last_status = 'manual' WHERE id = ?")
        .run(nowIso, routine.id);
      appendEventLog(this.db, {
        eventType: 'routine.updated',
        entityType: 'routine',
        entityId: routine.id,
        payload: { routine_id: routine.id, status: 'manual' },
        createdAt: nowIso,
      });
    });
    return this.spawnRunForRoutine(
      routine,
      cfg,
      `manual:${randomUUID()}`,
      nowIso,
      options.threadId ?? 'thread_main',
    );
  }

  private spawnRunForRoutine(
    routine: RoutineRow,
    cfg: RoutineConfig,
    idempotencySuffix: string,
    nowIso: string,
    defaultThreadId: string,
  ): RunRow {
    const isAgentTask = cfg.kind === 'agent';
    const spawned = this.store.spawnRun(
      {
        schema_version: '1.0',
        idempotency_key: `routine:${routine.id}:${idempotencySuffix}`,
        trace_id: `tr_rtn_${randomUUID()}`,
        thread_id: cfg.target_thread_id ?? defaultThreadId,
        session_key: `ailora:scheduler:${routine.id}`,
        title: routine.title,
        intent: cfg.intent ?? 'Scheduled routine execution',
        acceptance_criteria: [],
        mode: isAgentTask ? 'react' : 'sop',
        ...(isAgentTask ? {} : { sop_id: routine.sop_id }),
        credential_scope: cfg.credential_scope ?? [],
        constraints: {
          max_rounds: cfg.max_rounds ?? 8,
          max_cost_usd: cfg.max_cost_usd ?? 0.5,
          timeout_ms: cfg.timeout_ms ?? 300_000,
          durability: 'async',
        },
        input_refs: [],
        worker_label: isAgentTask
          ? (WORKER_ADAPTER_LABELS[
              (cfg.worker_adapter as keyof typeof WORKER_ADAPTER_LABELS) ?? 'builtin'
            ] ?? 'Ailora')
          : '例行整理',
        worker_role: isAgentTask ? 'scheduled' : 'sop',
      },
      nowIso,
    );

    if (spawned.created) {
      withImmediateTx(this.db, () => {
        if (isAgentTask) {
          this.db
            .prepare('UPDATE runs SET worker_adapter = ? WHERE id = ?')
            .run(cfg.worker_adapter ?? 'builtin', spawned.run.id);
          const taskMeta = {
            intent: cfg.intent ?? routine.title,
            routine_id: routine.id,
            permission_mode: cfg.permission_mode ?? 'auto',
            worker_adapter: cfg.worker_adapter ?? 'builtin',
            ...(cfg.goal_id ? { goal_id: cfg.goal_id } : {}),
          };
          this.db
            .prepare(
              `INSERT OR REPLACE INTO run_context (run_id, key, value_json, updated_at)
               VALUES (?, 'task_meta', ?, ?)`,
            )
            .run(spawned.run.id, JSON.stringify(taskMeta), nowIso);
        }
        if (cfg.goal_id) {
          const updatedGoal = this.db
            .prepare('UPDATE goals SET updated_at = ? WHERE id = ?')
            .run(nowIso, cfg.goal_id);
          if (updatedGoal.changes > 0) {
            appendEventLog(this.db, {
              eventType: 'goal.updated',
              entityType: 'goal',
              entityId: cfg.goal_id,
              payload: { goal_id: cfg.goal_id, routine_id: routine.id },
              createdAt: nowIso,
            });
          }
        }
      });
    }

    return this.store.requireRun(spawned.run.id);
  }
}
