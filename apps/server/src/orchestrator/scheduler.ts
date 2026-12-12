import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, safeJsonParse } from '@ailora/protocol';
import { z } from 'zod';
import { withImmediateTx } from '../db/index.js';
import type { RunRow, RunStore } from './checkpointer.js';

const RoutineConfigSchema = z
  .object({
    intent: z.string().min(1).default('Scheduled routine execution'),
    max_rounds: z.number().int().min(1).max(24).default(8),
    max_cost_usd: z.number().min(0.01).max(10).default(0.5),
    timeout_ms: z.number().int().min(1000).max(3_600_000).default(300_000),
    credential_scope: z.array(z.string().regex(/^cred:\/\/[a-z0-9._-]+$/)).default([]),
  })
  .strict();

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

/**
 * Computes the next UTC execution timestamp strictly after `afterMs` for standard 5-field cron expressions.
 */
export function computeNextCronTimestamp(rawExpr: string, afterMs: number): string {
  const expr = CRON_ALIASES[rawExpr.trim()] ?? rawExpr.trim();
  const fields = expr.split(/\s+/);
  if (fields.length !== 5) {
    throw new AiloraError('ERR_VALIDATION', `Expected 5-field cron expression, got "${rawExpr}"`);
  }
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];

  const startMinuteMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  // Scan up to 32 days (46,080 minutes) deterministically cleanly covering @weekly/@daily/hourly.
  for (let i = 0; i < 46_080; i++) {
    const candidate = new Date(startMinuteMs + i * 60_000);
    const minute = candidate.getUTCMinutes();
    const hour = candidate.getUTCHours();
    const dom = candidate.getUTCDate();
    const month = candidate.getUTCMonth() + 1;
    const dow = candidate.getUTCDay();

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
    readonly title: string;
    readonly cronExpr: string;
    readonly sopId: string;
    readonly misfirePolicy?: 'skip' | 'run_once' | undefined;
    readonly config?: z.input<typeof RoutineConfigSchema> | undefined;
    readonly nowMs?: number | undefined;
  }): RoutineRow {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const nextRunAt = computeNextCronTimestamp(input.cronExpr, nowMs);
    const config = RoutineConfigSchema.parse(input.config ?? {});
    const id = input.id ?? `rtn_${randomUUID()}`;

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO routines (
             id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          input.title,
          input.cronExpr,
          input.sopId,
          JSON.stringify(config),
          input.misfirePolicy ?? 'run_once',
          nextRunAt,
          nowIso,
        );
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
      const nextRunAt = computeNextCronTimestamp(routine.cron_expr, nowMs);
      const dueMs = Date.parse(routine.next_run_at);
      // Treat >15 minutes behind schedule as misfire subject to misfire_policy.
      const isMisfire = Number.isFinite(dueMs) && nowMs - dueMs > 15 * 60_000;

      if (isMisfire && routine.misfire_policy === 'skip') {
        withImmediateTx(this.db, () => {
          this.db
            .prepare(
              `UPDATE routines
               SET next_run_at = ?, last_run_at = ?, last_status = 'skipped_misfire'
               WHERE id = ? AND next_run_at = ?`,
            )
            .run(nextRunAt, nowIso, routine.id, routine.next_run_at);
        });
        outcomes.push({
          routineId: routine.id,
          spawnedRun: null,
          skippedMisfire: true,
          nextRunAt,
        });
        continue;
      }

      const rawCfg = safeJsonParse<Record<string, unknown>>(routine.config_json);
      const parsedCfg = RoutineConfigSchema.safeParse(rawCfg);
      if (!parsedCfg.success) {
        throw new AiloraError('ERR_VALIDATION', `Invalid routine config for "${routine.id}"`, {
          details: { issues: parsedCfg.error.issues },
        });
      }
      const cfg = parsedCfg.data;
      const claimChanged = withImmediateTx(this.db, () => {
        const res = this.db
          .prepare(
            `UPDATE routines
             SET next_run_at = ?, last_run_at = ?, last_status = 'dispatched'
             WHERE id = ? AND next_run_at = ?`,
          )
          .run(nextRunAt, nowIso, routine.id, routine.next_run_at);
        return res.changes === 1;
      });

      if (!claimChanged) {
        continue;
      }

      const spawned = this.store.spawnRun(
        {
          schema_version: '1.0',
          idempotency_key: `routine:${routine.id}:${routine.next_run_at}`,
          trace_id: `tr_rtn_${randomUUID()}`,
          thread_id: options.threadId,
          session_key: `ailora:scheduler:${routine.id}`,
          title: routine.title,
          intent: cfg.intent ?? 'Scheduled routine execution',
          acceptance_criteria: [],
          mode: 'sop',
          sop_id: routine.sop_id,
          credential_scope: cfg.credential_scope ?? [],
          constraints: {
            max_rounds: cfg.max_rounds ?? 8,
            max_cost_usd: cfg.max_cost_usd ?? 0.5,
            timeout_ms: cfg.timeout_ms ?? 300_000,
            durability: 'async',
          },
          input_refs: [],
        },
        nowIso,
      );

      outcomes.push({
        routineId: routine.id,
        spawnedRun: spawned.run,
        skippedMisfire: false,
        nextRunAt,
      });
    }

    return outcomes;
  }
}
