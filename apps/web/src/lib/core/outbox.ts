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
  constructor(private readonly storage: OutboxStorageAdapter) {}

  async list(): Promise<readonly QueuedOutboxEntry[]> {
    return this.storage.load();
  }

  async enqueue(rawMutation: OutboxMutation): Promise<{ readonly enqueued: boolean }> {
    const mutation = OutboxMutationSchema.parse(rawMutation);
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
  }

  async flush(
    dispatcher: OutboxDispatcher,
    nowIso = new Date().toISOString(),
  ): Promise<FlushSummary> {
    const entries = [...(await this.storage.load())];
    const remaining: QueuedOutboxEntry[] = [];
    let sentCount = 0;
    let failedPermanentCount = 0;
    let pausedOnRetryableError = false;

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;

      if (entry.status === 'failed') {
        remaining.push(entry);
        continue;
      }

      if (pausedOnRetryableError) {
        remaining.push(entry);
        continue;
      }

      const result = await dispatcher(entry.mutation);
      if (result.ok) {
        sentCount += 1;
        continue;
      }

      if (result.retryable) {
        pausedOnRetryableError = true;
        remaining.push({
          ...entry,
          attempts: entry.attempts + 1,
          status: 'pending',
          lastErrorCode: result.errorCode,
          lastAttemptAt: nowIso,
        });
      } else {
        failedPermanentCount += 1;
        remaining.push({
          ...entry,
          attempts: entry.attempts + 1,
          status: 'failed',
          lastErrorCode: result.errorCode,
          lastAttemptAt: nowIso,
        });
      }
    }

    await this.storage.save(remaining);
    return {
      sentCount,
      failedPermanentCount,
      pausedOnRetryableError,
      remainingCount: remaining.filter((entry) => entry.status === 'pending').length,
    };
  }
}
