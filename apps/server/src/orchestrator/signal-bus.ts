import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTx } from '../db/index.js';
import type { WorkerSteerMessage } from '../worker/index.js';

export type SignalLane = 'urgent' | 'normal' | 'background';
export type SignalSourceLayer = 'chat' | 'router' | 'worker' | 'watch' | 'attention' | 'system';

export interface RouterSignalRow {
  readonly id: string;
  readonly lane: SignalLane;
  readonly source_layer: SignalSourceLayer;
  readonly signal_type: string;
  readonly thread_id: string | null;
  readonly run_id: string | null;
  readonly dedup_key: string | null;
  readonly payload_json: string;
  readonly status: 'pending' | 'processing' | 'done' | 'dropped';
  readonly attempts: number;
  readonly available_at: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly processed_at: string | null;
}

export interface EnqueueSignalInput {
  readonly lane: SignalLane;
  readonly sourceLayer: SignalSourceLayer;
  readonly signalType: string;
  readonly threadId?: string | undefined;
  readonly runId?: string | undefined;
  readonly dedupKey?: string | undefined;
  readonly payload: Record<string, unknown>;
  readonly availableAt?: string | undefined;
  readonly nowIso?: string | undefined;
}

/**
 * SQLite-backed priority signal bus (`router_signals`) coordinating urgent user steers,
 * WATCH safety findings, worker completion notices, and background ATTENTION nudges.
 */
export class RouterSignalBus {
  constructor(private readonly db: DatabaseSync) {}

  enqueue(input: EnqueueSignalInput): string {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const availableAt = input.availableAt ?? nowIso;
    const serialized = JSON.stringify(input.payload);
    const id = `sig_${randomUUID().slice(0, 12)}`;

    return withImmediateTx(this.db, () => {
      if (input.dedupKey) {
        const existing = this.db
          .prepare(
            `SELECT id FROM router_signals
             WHERE dedup_key = ? AND status IN ('pending', 'processing')`,
          )
          .get(input.dedupKey) as { id: string } | undefined;
        if (existing) {
          this.db
            .prepare(
              `UPDATE router_signals
               SET lane = ?, payload_json = ?, available_at = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run(input.lane, serialized, availableAt, nowIso, existing.id);
          return existing.id;
        }
      }

      this.db
        .prepare(
          `INSERT INTO router_signals (
             id, lane, source_layer, signal_type, thread_id, run_id, dedup_key,
             payload_json, status, attempts, available_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
        )
        .run(
          id,
          input.lane,
          input.sourceLayer,
          input.signalType,
          input.threadId ?? null,
          input.runId ?? null,
          input.dedupKey ?? null,
          serialized,
          availableAt,
          nowIso,
          nowIso,
        );
      return id;
    });
  }

  claimNext(nowIso = new Date().toISOString()): RouterSignalRow | null {
    return withImmediateTx(this.db, () => {
      const next = this.db
        .prepare(
          `SELECT * FROM router_signals
           WHERE status = 'pending' AND available_at <= ?
           ORDER BY
             CASE lane WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC,
             created_at ASC
           LIMIT 1`,
        )
        .get(nowIso) as RouterSignalRow | undefined;
      if (!next) return null;

      this.db
        .prepare(
          `UPDATE router_signals
           SET status = 'processing', attempts = attempts + 1, updated_at = ?
           WHERE id = ?`,
        )
        .run(nowIso, next.id);

      return { ...next, status: 'processing', attempts: next.attempts + 1 };
    });
  }

  ack(signalId: string, nowIso = new Date().toISOString()): void {
    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE router_signals
           SET status = 'done', processed_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nowIso, nowIso, signalId);
    });
  }

  fail(signalId: string, errorMessage: string, retryDelayMs = 5_000): 'pending' | 'dropped' {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTx(this.db, () => {
      const row = this.db
        .prepare('SELECT attempts, payload_json FROM router_signals WHERE id = ?')
        .get(signalId) as { attempts: number; payload_json: string } | undefined;
      if (!row) return 'dropped';

      let payloadObj: Record<string, unknown> = {};
      try {
        payloadObj = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        payloadObj = {};
      }
      payloadObj['last_error'] = errorMessage.slice(0, 300);

      if (row.attempts >= 3) {
        this.db
          .prepare(
            `UPDATE router_signals
             SET status = 'dropped', payload_json = ?, processed_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(JSON.stringify(payloadObj), nowIso, nowIso, signalId);
        return 'dropped';
      }

      const nextAt = new Date(nowMs + retryDelayMs * Math.max(1, row.attempts)).toISOString();
      this.db
        .prepare(
          `UPDATE router_signals
           SET status = 'pending', payload_json = ?, available_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(JSON.stringify(payloadObj), nextAt, nowIso, signalId);
      return 'pending';
    });
  }

  drainRunSteers(runId: string, nowIso = new Date().toISOString()): WorkerSteerMessage[] {
    return withImmediateTx(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT id, run_id, signal_type, payload_json, created_at
           FROM router_signals
           WHERE run_id = ? AND signal_type IN ('worker.steer', 'worker.cancel') AND status = 'pending'
           ORDER BY
             CASE lane WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END ASC,
             created_at ASC`,
        )
        .all(runId) as Array<{
        id: string;
        run_id: string;
        signal_type: string;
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
          const parsed = JSON.parse(r.payload_json) as { instruction?: string };
          const text = parsed.instruction?.trim();
          if (text) {
            out.push({
              id: r.id,
              runId: r.run_id,
              instruction: text,
              receivedAt: r.created_at,
            });
          }
        } catch {
          // Ignore malformed payload cleanly
        }
      }
      return out;
    });
  }

  listRecent(limit = 30): readonly RouterSignalRow[] {
    return this.db
      .prepare('SELECT * FROM router_signals ORDER BY created_at DESC LIMIT ?')
      .all(limit) as unknown as RouterSignalRow[];
  }
}
