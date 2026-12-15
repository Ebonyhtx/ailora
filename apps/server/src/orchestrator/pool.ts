import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTx } from '../db/index.js';
import type { WorkerSteerMessage } from '../worker/index.js';
import type { RunRow, RunStore } from './checkpointer.js';
import type { RouterSignalBus } from './signal-bus.js';

export type PoolTaskExecutor = (
  run: RunRow,
  helpers: {
    readonly abortSignal: AbortSignal;
    readonly drainSteers: () => readonly WorkerSteerMessage[];
  },
) => Promise<{
  readonly summaryMd?: string | undefined;
}>;

/**
 * Bounded Concurrent Worker Pool (`maxConcurrency = 3` default):
 * tracks active run handles, accepts parked mid-flight steers, supports interrupt -> checkpoint
 * -> resume, and emits ATTENTION signals upon terminal transitions.
 */
export class ConcurrentRunPool {
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly parkedSteers = new Map<string, WorkerSteerMessage[]>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly store: RunStore,
    private readonly signalBus: RouterSignalBus,
    readonly maxConcurrency = 3,
    private readonly onSlotAvailable?: (() => void) | undefined,
  ) {}

  activeCount(): number {
    return this.activeControllers.size;
  }

  getActiveRunIds(): readonly string[] {
    return [...this.activeControllers.keys()];
  }

  parkSteer(runId: string, instruction: string, steerId = `stk_${Date.now()}`): void {
    const clean = instruction.trim();
    if (!clean) return;
    const list = this.parkedSteers.get(runId) ?? [];
    list.push({
      id: steerId,
      runId,
      instruction: clean,
      receivedAt: new Date().toISOString(),
    });
    this.parkedSteers.set(runId, list);
  }

  drainSteers(runId: string): WorkerSteerMessage[] {
    const busSteers = this.signalBus.drainRunSteers(runId);
    const parked = this.parkedSteers.get(runId) ?? [];
    if (parked.length > 0) {
      this.parkedSteers.delete(runId);
    }
    return [...parked, ...busSteers];
  }

  interruptRun(runId: string, reason = 'user_paused'): RunRow {
    const ac = this.activeControllers.get(runId);
    if (ac) {
      ac.abort();
    }
    const existing = this.store.requireRun(runId);
    if (existing.status === 'running' || existing.status === 'queued') {
      return this.store.transitionRun(runId, 'paused', {
        reason,
        checkpointState: { paused_reason: reason, paused_at: new Date().toISOString() },
        nextStep: 'resume_worker',
      });
    }
    return existing;
  }

  resumeRun(runId: string, reason = 'resumed'): RunRow {
    const existing = this.store.requireRun(runId);
    if (existing.status === 'paused' || existing.status === 'failed') {
      return this.store.transitionRun(runId, 'running', {
        reason,
        leaseOwner: 'resume_pending',
        leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
    }
    return existing;
  }

  async drainOnce(executor: PoolTaskExecutor, limit = this.maxConcurrency): Promise<number> {
    const safeLimit = Math.max(1, limit);
    const availableSlots = Math.min(
      safeLimit,
      Math.max(0, this.maxConcurrency - this.activeControllers.size),
    );
    if (availableSlots === 0) return 0;

    const queued = this.db
      .prepare(
        `SELECT * FROM runs
         WHERE status = 'queued' OR (status = 'running' AND lease_owner = 'resume_pending')
         ORDER BY created_at ASC LIMIT ?`,
      )
      .all(availableSlots) as unknown as RunRow[];

    const toRun = queued.filter((r) => !this.activeControllers.has(r.id));
    if (toRun.length === 0) return 0;

    await Promise.all(
      toRun.map(async (run) => {
        const ac = new AbortController();
        this.activeControllers.set(run.id, ac);
        try {
          const outcome = await executor(run, {
            abortSignal: ac.signal,
            drainSteers: () => this.drainSteers(run.id),
          });
          // An interrupted executor is unwinding from a pause; it must never
          // overwrite summary or enqueue completion signals for a run that may
          // already have been resumed by a fresh executor.
          if (!ac.signal.aborted) {
            const latest = this.store.getRunById(run.id);
            if (outcome.summaryMd) {
              withImmediateTx(this.db, () => {
                this.db
                  .prepare('UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ?')
                  .run(outcome.summaryMd!, new Date().toISOString(), run.id);
              });
            }
            if (latest && (latest.status === 'completed' || latest.status === 'failed')) {
              this.signalBus.enqueue({
                lane: 'background',
                sourceLayer: 'worker',
                signalType: 'attention.run_completed',
                threadId: run.thread_id,
                runId: run.id,
                dedupKey: `att:done:${run.id}`,
                payload: {
                  run_id: run.id,
                  title: run.title,
                  status: latest.status,
                  summary_md: outcome.summaryMd ?? latest.summary_md ?? '',
                },
              });
            }
          }
        } catch (err) {
          const cur = this.store.getRunById(run.id);
          const reason = err instanceof Error ? err.message.slice(0, 240) : 'worker_exception';
          if (!ac.signal.aborted && cur && (cur.status === 'running' || cur.status === 'queued')) {
            try {
              this.store.transitionRun(run.id, 'failed', { reason });
              this.signalBus.enqueue({
                lane: 'background',
                sourceLayer: 'worker',
                signalType: 'attention.run_completed',
                threadId: run.thread_id,
                runId: run.id,
                dedupKey: `att:done:${run.id}`,
                payload: {
                  run_id: run.id,
                  title: run.title,
                  status: 'failed',
                  summary_md: reason,
                },
              });
            } catch {
              // Ignore secondary transition failure if concurrent update won
            }
          }
        } finally {
          if (this.activeControllers.get(run.id) === ac) {
            this.activeControllers.delete(run.id);
          }
          // A pause -> immediate resume can leave a `resume_pending` row while the
          // interrupted executor is still unwinding. Once the slot is actually free,
          // nudge the host to drain it (and any queued work waiting on this slot).
          try {
            const pending = this.db
              .prepare(
                "SELECT 1 AS found FROM runs WHERE status = 'queued' OR (status = 'running' AND lease_owner = 'resume_pending') LIMIT 1",
              )
              .get() as { found: number } | undefined;
            if (pending) this.onSlotAvailable?.();
          } catch {
            // Non-fatal if DB closed during shutdown
          }
        }
      }),
    );

    return toRun.length;
  }
}
