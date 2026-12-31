import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Logger } from 'pino';
import type { ThreadInboxItem, ThreadInboxStatus } from '@ailora/protocol';
import {
  appendEventLog,
  isInImmediateTx,
  onImmediateTxCommit,
  withImmediateTx,
  withImmediateTxIfNeeded,
} from '../db/index.js';
import {
  claimNextPendingBatch,
  countPendingByThread,
  drainPendingForStep,
  enqueueInboxItem,
  markInboxItemFailed,
  markInboxItemsProcessed,
  type EnqueueInboxItemInput,
} from '../db/thread-inbox-store.js';
import type { RealtimeWsHub } from './ws-hub.js';

export interface InboxTurnExecutionContext {
  readonly threadId: string;
  readonly claimerId: string;
  /**
   * Non-blocking step-boundary inbox drain for an active `AgentLoop`.
   * Atomically claims newly arrived items in strict `priority DESC, created_at ASC` order
   * (so `REMINDER_INBOX_PRIORITY = 100` reminders jump ahead with zero deferral), marks them
   * as tracked by the current turn for completion accounting, and broadcasts `inbox.updated`.
   */
  readonly drainStepInbox: (limit?: number) => readonly ThreadInboxItem[];
  /** Aborted strictly on explicit user stop (`stopThread`, `/stop`, thread delete, or shutdown). */
  readonly signal: AbortSignal;
}

export type ThreadInboxTurnExecutor = (
  threadId: string,
  initialBatch: readonly ThreadInboxItem[],
  ctx: InboxTurnExecutionContext,
) => Promise<void>;

export type ThreadCascadeStopHook = (threadId: string, reason?: string) => Promise<void> | void;

export interface ThreadInboxCoordinatorOptions {
  readonly db: DatabaseSync;
  readonly wsHub?: RealtimeWsHub | undefined;
  readonly onExecuteTurn: ThreadInboxTurnExecutor;
  readonly onCascadeStopThread?: ThreadCascadeStopHook | undefined;
  readonly maxBatchSize?: number | undefined;
  readonly logger?: Logger | undefined;
}

export interface ThreadInboxEnqueueResult {
  readonly item: ThreadInboxItem;
  readonly deduplicated: boolean;
  readonly queuedAhead: number;
  readonly activeTurn: boolean;
}

export interface StopThreadResult {
  readonly stopped: boolean;
  readonly cascaded: boolean;
}

interface ActiveThreadSlot {
  readonly threadId: string;
  readonly claimerId: string;
  abortController: AbortController | null;
  explicitStopRequested: boolean;
  readonly promise: Promise<void>;
}

/**
 * Lane 1 per-thread single-active asynchronous inbox consumer (`ADR-0123` Pillar E).
 *
 * Guarantees:
 * - At most one active Main Agent turn per thread at any instant.
 * - Enqueuing new items onto an active thread NEVER aborts or supersedes the running turn;
 *   newly arrived items stay in durable SQLite `thread_inbox` ordered `priority DESC, created_at ASC`
 *   (so `REMINDER_INBOX_PRIORITY = 100` reminders always jump to the front) and are drained at
 *   the next step boundary via `drainStepInbox()` or immediately after the active turn finishes.
 * - Explicit Stop (`stopThread` from the Stop button, `/stop`, or thread deletion) aborts the
 *   active turn's `AbortController` and optionally triggers `onCascadeStopThread`.
 */
export class ThreadInboxCoordinator {
  private readonly db: DatabaseSync;
  private readonly wsHub?: RealtimeWsHub | undefined;
  private readonly onExecuteTurn: ThreadInboxTurnExecutor;
  private readonly onCascadeStopThread?: ThreadCascadeStopHook | undefined;
  private readonly maxBatchSize: number;
  private readonly logger?: Logger | undefined;
  private readonly activeThreads = new Map<string, ActiveThreadSlot>();
  private stopped = false;

  constructor(options: ThreadInboxCoordinatorOptions) {
    this.db = options.db;
    this.wsHub = options.wsHub;
    this.onExecuteTurn = options.onExecuteTurn;
    this.onCascadeStopThread = options.onCascadeStopThread;
    this.maxBatchSize = Math.min(100, Math.max(1, Math.trunc(options.maxBatchSize ?? 16)));
    this.logger = options.logger;
  }

  isThreadActive(threadId: string): boolean {
    return this.activeThreads.has(threadId);
  }

  /**
   * Atomically enqueues an item into `thread_inbox`, records `inbox.enqueued` in `event_log`,
   * broadcasts `inbox.updated` after commit, and wakes the thread consumer without aborting
   * any in-flight turn.
   */
  enqueue(input: EnqueueInboxItemInput): ThreadInboxEnqueueResult {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const activeTurn = this.activeThreads.has(input.threadId);
    const inOuterTx = isInImmediateTx(this.db);

    const { item, deduplicated, queuedAhead, pendingCount } = withImmediateTxIfNeeded(
      this.db,
      () => {
        const priorPending = countPendingByThread(this.db, input.threadId);
        const enqueued = enqueueInboxItem(this.db, { ...input, nowIso });
        const afterPending = countPendingByThread(this.db, input.threadId);

        if (!enqueued.deduplicated) {
          appendEventLog(this.db, {
            eventType: 'inbox.enqueued',
            entityType: 'thread_inbox',
            entityId: enqueued.item.id,
            payload: {
              thread_id: enqueued.item.thread_id,
              inbox_item_id: enqueued.item.id,
              inbox_kind: enqueued.item.kind,
              sender_role: enqueued.item.sender_role,
              priority: enqueued.item.priority,
              status: enqueued.item.status,
              pending_count: afterPending,
              ...(enqueued.item.source_message_id
                ? { source_message_id: enqueued.item.source_message_id }
                : {}),
              ...(enqueued.item.source_run_id
                ? { source_run_id: enqueued.item.source_run_id }
                : {}),
            },
            createdAt: nowIso,
          });
        }

        return {
          item: enqueued.item,
          deduplicated: enqueued.deduplicated,
          queuedAhead: enqueued.deduplicated ? Math.max(0, afterPending - 1) : priorPending,
          pendingCount: afterPending,
        };
      },
    );

    const postCommit = (): void => {
      if (!deduplicated) {
        this.wsHub?.emitInboxUpdated({
          threadId: item.thread_id,
          inboxItemId: item.id,
          inboxKind: item.kind,
          status: item.status,
          pendingCount,
          updatedAt: nowIso,
        });
        this.wsHub?.flushPendingEvents();
      }
      if (!deduplicated || item.status === 'pending') {
        this.wakeThread(item.thread_id);
      }
    };

    if (inOuterTx) {
      onImmediateTxCommit(this.db, postCommit);
    } else {
      postCommit();
    }

    return {
      item,
      deduplicated,
      queuedAhead,
      activeTurn,
    };
  }

  /**
   * Wakes the single-active consumer for `threadId` if it is currently idle and has pending
   * rows. Never interrupts or supersedes an active turn.
   */
  wakeThread(threadId: string): boolean {
    if (this.stopped) return false;
    if (this.activeThreads.has(threadId)) return false;
    if (countPendingByThread(this.db, threadId) === 0) return false;

    const claimerId = `inbox_${randomUUID().slice(0, 12)}`;
    const slot: ActiveThreadSlot = {
      threadId,
      claimerId,
      abortController: null,
      explicitStopRequested: false,
      promise: Promise.resolve(),
    };

    const runPromise = this.runThreadLoop(slot).finally(() => {
      if (this.activeThreads.get(threadId) === slot) {
        this.activeThreads.delete(threadId);
      }
    });
    (slot as { promise: Promise<void> }).promise = runPromise;
    this.activeThreads.set(threadId, slot);
    return true;
  }

  /**
   * Explicitly stops the active turn on `threadId` (Stop button, `/stop`, `/cancel`, or thread
   * deletion). Aborts the active `AbortController` and, when `options.cascade` is true, invokes
   * the optional `onCascadeStopThread` hook to stop child subagents/resources.
   */
  async stopThread(
    threadId: string,
    options?: { readonly cascade?: boolean | undefined; readonly reason?: string | undefined },
  ): Promise<StopThreadResult> {
    const slot = this.activeThreads.get(threadId);
    let stoppedActive = false;
    if (slot) {
      slot.explicitStopRequested = true;
      if (slot.abortController && !slot.abortController.signal.aborted) {
        slot.abortController.abort(options?.reason ?? 'user_stopped');
        stoppedActive = true;
      } else {
        stoppedActive = true;
      }
    }

    let cascaded = false;
    if (options?.cascade && this.onCascadeStopThread) {
      try {
        await this.onCascadeStopThread(threadId, options.reason);
        cascaded = true;
      } catch (err) {
        this.logger?.error(
          { err, threadId, reason: options.reason },
          'ThreadInboxCoordinator cascade stop hook failed',
        );
      }
    }

    return { stopped: stoppedActive, cascaded };
  }

  async waitForThreadIdle(threadId: string): Promise<void> {
    while (true) {
      const slot = this.activeThreads.get(threadId);
      if (!slot) return;
      await slot.promise;
      if (!this.activeThreads.has(threadId)) return;
    }
  }

  async waitForAllIdle(): Promise<void> {
    while (this.activeThreads.size > 0) {
      await Promise.allSettled([...this.activeThreads.values()].map((slot) => slot.promise));
    }
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    for (const slot of this.activeThreads.values()) {
      slot.explicitStopRequested = true;
      if (slot.abortController && !slot.abortController.signal.aborted) {
        slot.abortController.abort('server_shutdown');
      }
    }
    await this.waitForAllIdle();
  }

  private emitInboxState(
    threadId: string,
    representative: ThreadInboxItem,
    status: ThreadInboxStatus,
    updatedAt: string,
  ): void {
    let pendingCount = 0;
    try {
      pendingCount = countPendingByThread(this.db, threadId);
    } catch {
      pendingCount = 0;
    }
    this.wsHub?.emitInboxUpdated({
      threadId,
      inboxItemId: representative.id,
      inboxKind: representative.kind,
      status,
      pendingCount,
      updatedAt,
    });
    this.wsHub?.flushPendingEvents();
  }

  private async runThreadLoop(slot: ActiveThreadSlot): Promise<void> {
    const { threadId, claimerId } = slot;
    while (!this.stopped && !slot.explicitStopRequested) {
      const batch = claimNextPendingBatch(this.db, threadId, claimerId, this.maxBatchSize);
      if (batch.length === 0) break;

      const representative = batch[0]!;
      const claimedIds = new Set<string>(batch.map((item) => item.id));
      this.emitInboxState(threadId, representative, 'processing', new Date().toISOString());

      const abortController = new AbortController();
      slot.abortController = abortController;
      if (slot.explicitStopRequested) {
        abortController.abort('user_stopped');
      }

      const drainStepInbox = (limit?: number): readonly ThreadInboxItem[] => {
        if (this.stopped || slot.explicitStopRequested || abortController.signal.aborted) {
          return [];
        }
        const drained = drainPendingForStep(
          this.db,
          threadId,
          claimerId,
          limit !== undefined ? { limit } : undefined,
        );
        if (drained.length > 0) {
          for (const item of drained) {
            claimedIds.add(item.id);
          }
          this.emitInboxState(threadId, drained[0]!, 'processing', new Date().toISOString());
        }
        return drained;
      };

      try {
        await this.onExecuteTurn(threadId, batch, {
          threadId,
          claimerId,
          drainStepInbox,
          signal: abortController.signal,
        });

        const ids = [...claimedIds];
        const nowIso = new Date().toISOString();
        let pendingAfter = 0;
        try {
          withImmediateTx(this.db, () => {
            markInboxItemsProcessed(this.db, ids, nowIso);
            pendingAfter = countPendingByThread(this.db, threadId);
            appendEventLog(this.db, {
              eventType: 'inbox.updated',
              entityType: 'thread_inbox',
              entityId: ids[ids.length - 1] ?? representative.id,
              payload: {
                thread_id: threadId,
                inbox_item_ids: ids,
                status: 'processed',
                pending_count: pendingAfter,
              },
              createdAt: nowIso,
            });
          });
        } catch (dbErr) {
          // Thread may have been deleted concurrently while the turn was winding down.
          this.logger?.warn({ err: dbErr, threadId }, 'Skipping inbox completion update');
        }
        this.wsHub?.emitInboxUpdated({
          threadId,
          inboxItemId: representative.id,
          inboxKind: representative.kind,
          status: 'processed',
          pendingCount: pendingAfter,
          updatedAt: nowIso,
        });
        this.wsHub?.flushPendingEvents();
      } catch (err) {
        const nowIso = new Date().toISOString();
        const errorMessage =
          err instanceof Error
            ? err.message
            : typeof err === 'string'
              ? err
              : 'Inbox turn execution failed';
        const ids = [...claimedIds];
        let pendingAfter = 0;
        try {
          withImmediateTx(this.db, () => {
            for (const id of ids) {
              markInboxItemFailed(this.db, id, errorMessage, nowIso);
            }
            pendingAfter = countPendingByThread(this.db, threadId);
            appendEventLog(this.db, {
              eventType: 'inbox.updated',
              entityType: 'thread_inbox',
              entityId: ids[ids.length - 1] ?? representative.id,
              payload: {
                thread_id: threadId,
                inbox_item_ids: ids,
                status: 'failed',
                error: errorMessage.slice(0, 400),
                pending_count: pendingAfter,
              },
              createdAt: nowIso,
            });
          });
        } catch (dbErr) {
          this.logger?.warn({ err: dbErr, threadId }, 'Skipping inbox failure update');
        }
        this.wsHub?.emitInboxUpdated({
          threadId,
          inboxItemId: representative.id,
          inboxKind: representative.kind,
          status: 'failed',
          pendingCount: pendingAfter,
          updatedAt: nowIso,
        });
        this.wsHub?.flushPendingEvents();
        if (!abortController.signal.aborted) {
          this.logger?.error(
            { err, threadId, inboxIds: ids },
            'ThreadInboxCoordinator turn failed',
          );
        }
      } finally {
        if (slot.abortController === abortController) {
          slot.abortController = null;
        }
      }
    }
  }
}
