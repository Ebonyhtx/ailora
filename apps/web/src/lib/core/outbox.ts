import { OutboxMutationSchema, type OutboxMutation } from '@ailora/protocol';

export type OutboxEntryStatus = 'pending' | 'failed';

export interface QueuedOutboxEntry {
  readonly mutation: OutboxMutation;
  readonly attempts: number;
  readonly status: OutboxEntryStatus;
  readonly lastErrorCode?: string | undefined;
  readonly lastAttemptAt?: string | undefined;
}

export interface OutboxStorageAdapter {
  load(): Promise<readonly QueuedOutboxEntry[]>;
  save(entries: readonly QueuedOutboxEntry[]): Promise<void>;
}

export type OutboxDispatchResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly retryable: boolean; readonly errorCode: string };

export type OutboxDispatcher = (mutation: OutboxMutation) => Promise<OutboxDispatchResult>;

export interface FlushSummary {
  readonly sentCount: number;
  readonly failedPermanentCount: number;
  readonly pausedOnRetryableError: boolean;
  readonly remainingCount: number;
}

export class MemoryOutboxStorage implements OutboxStorageAdapter {
  private entries: QueuedOutboxEntry[] = [];

  async load(): Promise<readonly QueuedOutboxEntry[]> {
    return [...this.entries];
  }

  async save(entries: readonly QueuedOutboxEntry[]): Promise<void> {
    this.entries = [...entries];
  }
}

/**
 * Storage-agnostic FIFO offline Outbox (`docs/03` Section 3.3).
 * Deduplicates by `client_mutation_id` so retries converge idempotently.
 */
export class OutboxQueue {
  private storageChain: Promise<unknown> = Promise.resolve();
  private inFlightFlush: Promise<FlushSummary> | null = null;
  private pendingFollowupFlush = false;

  constructor(private readonly storage: OutboxStorageAdapter) {}

  private withStorageLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.storageChain.catch(() => undefined).then(fn);
    this.storageChain = run.catch(() => undefined);
    return run;
  }

  async list(): Promise<readonly QueuedOutboxEntry[]> {
    return this.withStorageLock(() => this.storage.load());
  }

  async remove(clientMutationId: string): Promise<boolean> {
    return this.withStorageLock(async () => {
      const current = [...(await this.storage.load())];
      const next = current.filter(
        (entry) => entry.mutation.client_mutation_id !== clientMutationId,
      );
      if (next.length === current.length) return false;
      await this.storage.save(next);
      return true;
    });
  }

  async retry(clientMutationId: string): Promise<boolean> {
    return this.withStorageLock(async () => {
      const current = [...(await this.storage.load())];
      let updated = false;
      const next = current.map((entry) => {
        if (entry.mutation.client_mutation_id !== clientMutationId) return entry;
        updated = true;
        return {
          mutation: entry.mutation,
          attempts: entry.attempts,
          status: 'pending' as const,
        };
      });
      if (!updated) return false;
      await this.storage.save(next);
      return true;
    });
  }

  async enqueue(rawMutation: OutboxMutation): Promise<{ readonly enqueued: boolean }> {
    const mutation = OutboxMutationSchema.parse(rawMutation);
    return this.withStorageLock(async () => {
      const current = [...(await this.storage.load())];
      const alreadyQueued = current.some(
        (entry) => entry.mutation.client_mutation_id === mutation.client_mutation_id,
      );
      if (alreadyQueued) {
        return { enqueued: false };
      }
      current.push({
        mutation,
        attempts: 0,
        status: 'pending',
      });
      await this.storage.save(current);
      return { enqueued: true };
    });
  }

  async flush(
    dispatcher: OutboxDispatcher,
    nowIso = new Date().toISOString(),
  ): Promise<FlushSummary> {
    if (this.inFlightFlush) {
      this.pendingFollowupFlush = true;
      return this.inFlightFlush;
    }
    const runFlush = (async (): Promise<FlushSummary> => {
      let sentCount = 0;
      let failedPermanentCount = 0;
      let pausedOnRetryableError = false;
      let finalEntries: readonly QueuedOutboxEntry[] = [];

      do {
        this.pendingFollowupFlush = false;
        const snapshot = await this.list();
        const pendingIds = snapshot
          .filter((entry) => entry.status === 'pending')
          .map((entry) => entry.mutation.client_mutation_id);

        for (const id of pendingIds) {
          if (pausedOnRetryableError) break;
          const currentEntry = await this.withStorageLock(async () => {
            const all = await this.storage.load();
            return all.find((e) => e.mutation.client_mutation_id === id && e.status === 'pending');
          });
          if (!currentEntry) continue;

          const result = await dispatcher(currentEntry.mutation);
          await this.withStorageLock(async () => {
            const latest = [...(await this.storage.load())];
            const idx = latest.findIndex((e) => e.mutation.client_mutation_id === id);
            if (idx === -1) {
              // Entry was discarded/removed while in flight; never resurrect it.
              return;
            }
            const latestEntry = latest[idx]!;
            if (result.ok) {
              latest.splice(idx, 1);
              sentCount += 1;
            } else if (result.retryable) {
              pausedOnRetryableError = true;
              latest[idx] = {
                ...latestEntry,
                attempts: latestEntry.attempts + 1,
                status: 'pending',
                lastErrorCode: result.errorCode,
                lastAttemptAt: nowIso,
              };
            } else {
              failedPermanentCount += 1;
              latest[idx] = {
                ...latestEntry,
                attempts: latestEntry.attempts + 1,
                status: 'failed',
                lastErrorCode: result.errorCode,
                lastAttemptAt: nowIso,
              };
            }
            await this.storage.save(latest);
          });
        }
        finalEntries = await this.list();
      } while (
        !pausedOnRetryableError &&
        (this.pendingFollowupFlush || finalEntries.some((entry) => entry.status === 'pending'))
      );

      return {
        sentCount,
        failedPermanentCount,
        pausedOnRetryableError,
        remainingCount: finalEntries.filter((entry) => entry.status === 'pending').length,
      };
    })();

    this.inFlightFlush = runFlush;
    try {
      return await runFlush;
    } finally {
      if (this.inFlightFlush === runFlush) {
        this.inFlightFlush = null;
        this.pendingFollowupFlush = false;
      }
    }
  }
}
