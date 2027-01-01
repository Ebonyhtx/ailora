import type { DatabaseSync } from 'node:sqlite';
import { USER_PAUSE_ABORT_REASON } from '@ailora/protocol';
import { withImmediateTx } from '../db/index.js';
import { projectModelText } from '../llm/index.js';
import type { WorkerSteerMessage } from '../worker/index.js';
import type { RunRow, RunStore } from './checkpointer.js';
import { parseRunRecoveryState } from './recovery.js';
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
 * tracks active run handles, drains durable mid-flight steers through `RouterSignalBus`,
 * and supports interrupt -> checkpoint -> resume.
 */
export class ConcurrentRunPool {
  private readonly activeControllers = new Map<string, AbortController>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly store: RunStore,
    private readonly signalBus: RouterSignalBus,
    readonly maxConcurrency = 3,
    private readonly onSlotAvailable?: (() => void) | undefined,
    private readonly shouldSkipRun?: ((run: RunRow) => boolean) | undefined,
  ) {}

  activeCount(): number {
    return this.activeControllers.size;
  }

  getActiveRunIds(): readonly string[] {
    return [...this.activeControllers.keys()];
  }

  drainSteers(runId: string): WorkerSteerMessage[] {
    return this.signalBus.drainRunSteers(runId);
  }

  /**
   * Aborts the live executor for a run that was explicitly stopped/cancelled. Without this,
   * `requestExplicitStop` only flips the DB status while an already-started worker keeps
   * executing and may publish duplicate deliverables.
   */
  cancelRun(runId: string): void {
    const ac = this.activeControllers.get(runId);
    if (ac) {
      ac.abort();
    }
  }

  interruptRun(runId: string, reason = 'user_paused'): RunRow {
    const ac = this.activeControllers.get(runId);
    if (ac) {
      ac.abort(USER_PAUSE_ABORT_REASON);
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
    if (
      existing.status === 'paused' ||
      existing.status === 'failed' ||
      existing.status === 'interrupted'
    ) {
      return this.store.transitionRun(runId, 'running', {
        reason,
        leaseOwner: 'resume_pending',
        leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        ...(existing.status === 'interrupted'
          ? {
              recoveryState: {
                ...parseRunRecoveryState(existing.recovery_state_json),
                resumed_at: new Date().toISOString(),
              },
            }
          : {}),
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
      .all(availableSlots * 4) as unknown as RunRow[];

    const toRun = queued
      .filter((r) => !this.activeControllers.has(r.id) && !this.shouldSkipRun?.(r))
      .slice(0, availableSlots);
    if (toRun.length === 0) return 0;

    await Promise.all(
      toRun.map(async (run) => {
        const ac = new AbortController();
        this.activeControllers.set(run.id, ac);
        try {
          // Close the race where a run is cancelled after this drain selected it but before
          // its controller was registered: `cancelRun` cannot abort a controller that did not
          // exist yet, so re-check the durable status before starting execution.
          const current = this.store.getRunById(run.id);
          if (
            ac.signal.aborted ||
            !current ||
            (current.status !== 'queued' && current.status !== 'running')
          ) {
            return;
          }
          const outcome = await executor(run, {
            abortSignal: ac.signal,
            drainSteers: () => this.drainSteers(run.id),
          });
          // Completion delivery is handled once through the unified Handoff → Attention
          // Gate exit; the pool must not enqueue a second legacy completion signal that
          // would linger as a permanently pending row or duplicate the notification.
          // An interrupted executor is unwinding from a pause; it must never overwrite
          // summary for a run that may already have been resumed by a fresh executor.
          if (!ac.signal.aborted) {
            if (outcome.summaryMd) {
              withImmediateTx(this.db, () => {
                this.db
                  .prepare('UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ?')
                  .run(projectModelText(outcome.summaryMd!), new Date().toISOString(), run.id);
              });
            }
          }
        } catch (err) {
          const cur = this.store.getRunById(run.id);
          const reason = err instanceof Error ? err.message.slice(0, 240) : 'worker_exception';
          if (!ac.signal.aborted && cur && (cur.status === 'running' || cur.status === 'queued')) {
            try {
              this.store.transitionRun(run.id, 'failed', { reason });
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
            const pendingRows = this.db
              .prepare(
                "SELECT * FROM runs WHERE status = 'queued' OR (status = 'running' AND lease_owner = 'resume_pending') LIMIT 16",
              )
              .all() as unknown as RunRow[];
            if (pendingRows.some((r) => !this.shouldSkipRun?.(r))) {
              this.onSlotAvailable?.();
            }
          } catch {
            // Non-fatal if DB closed during shutdown
          }
        }
      }),
    );

    return toRun.length;
  }
}
