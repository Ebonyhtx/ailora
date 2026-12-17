import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError } from '@ailora/protocol';
import { withImmediateTxIfNeeded } from '../db/index.js';
import type { WorkerSteerMessage } from '../worker/index.js';

export interface EnqueueSteerInput {
  readonly runId: string;
  readonly threadId: string;
  readonly instruction: string;
  readonly briefVersion?: number | undefined;
  readonly via?: string | undefined;
  readonly checkpointId?: string | undefined;
  readonly nowIso?: string | undefined;
}

/**
 * Sole durable steering transport (`router_signals`, `signal_type = 'worker.steer'`).
 *
 * Every producer (main turn steer intent, brief revisions, checkpoint changes, recovery
 * resume, `steer_worker`) writes through this function. It joins an enclosing
 * `BEGIN IMMEDIATE` transaction when one is active so multi-table mutations stay atomic.
 *
 * The historical `source_layer` column retains its migration `0002` CHECK enum for old
 * rows; new steer rows are written as `chat` (user-originated work control).
 */
export function enqueueSteer(db: DatabaseSync, input: EnqueueSteerInput): string {
  const instruction = input.instruction.trim();
  if (!instruction) {
    throw new AiloraError('ERR_VALIDATION', 'Steer instruction is required');
  }
  const nowIso = input.nowIso ?? new Date().toISOString();
  const payload: Record<string, unknown> = {
    run_id: input.runId,
    action: 'steer',
    instruction,
  };
  if (input.briefVersion !== undefined) payload['brief_version'] = input.briefVersion;
  if (input.via) payload['via'] = input.via;
  if (input.checkpointId) payload['checkpoint_id'] = input.checkpointId;
  const id = `sig_${randomUUID().slice(0, 12)}`;

  return withImmediateTxIfNeeded(db, () => {
    db.prepare(
      `INSERT INTO router_signals (
         id, lane, source_layer, signal_type, thread_id, run_id, dedup_key,
         payload_json, status, attempts, available_at, created_at, updated_at
       ) VALUES (?, 'urgent', 'chat', 'worker.steer', ?, ?, NULL, ?, 'pending', 0, ?, ?, ?)`,
    ).run(id, input.threadId, input.runId, JSON.stringify(payload), nowIso, nowIso, nowIso);
    return id;
  });
}

/**
 * SQLite-backed durable steering queue. `router_signals` no longer carries generic
 * scheduler lanes: user/run-control steering is the only active signal type, while
 * historical non-steer rows are closed by migration `0032`.
 */
export class RouterSignalBus {
  constructor(private readonly db: DatabaseSync) {}

  enqueueSteer(input: EnqueueSteerInput): string {
    return enqueueSteer(this.db, input);
  }

  drainRunSteers(runId: string, nowIso = new Date().toISOString()): WorkerSteerMessage[] {
    return withImmediateTxIfNeeded(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT id, run_id, payload_json, created_at
           FROM router_signals
           WHERE run_id = ? AND signal_type = 'worker.steer' AND status = 'pending'
           ORDER BY
             CASE lane WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC,
             created_at ASC`,
        )
        .all(runId) as Array<{
        id: string;
        run_id: string;
        payload_json: string;
        created_at: string;
      }>;

      if (rows.length === 0) return [];
      const out: WorkerSteerMessage[] = [];
      for (const r of rows) {
        this.db
          .prepare(
            `UPDATE router_signals
             SET status = 'done', processed_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(nowIso, nowIso, r.id);
        try {
          const parsed = JSON.parse(r.payload_json) as {
            instruction?: string;
            brief_version?: unknown;
          };
          const text = parsed.instruction?.trim();
          if (!text) continue;
          const briefVersion =
            typeof parsed.brief_version === 'number' &&
            Number.isFinite(parsed.brief_version) &&
            parsed.brief_version >= 1
              ? Math.floor(parsed.brief_version)
              : undefined;
          out.push({
            id: r.id,
            runId: r.run_id,
            instruction: text,
            receivedAt: r.created_at,
            ...(briefVersion !== undefined ? { briefVersion } : {}),
          });
        } catch {
          // Ignore malformed payload cleanly; the row is still acknowledged.
        }
      }
      return out;
    });
  }
}
