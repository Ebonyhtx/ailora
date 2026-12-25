import {
  OutboxQueue,
  type FlushSummary,
  type OutboxDispatcher,
  type OutboxStorageAdapter,
  type QueuedOutboxEntry,
} from './core/index.js';
import type { OutboxMutation } from '@ailora/protocol';

const DB_NAME = 'ailora_pwa_v1';
const STORE_NAME = 'outbox';
const QUEUE_KEY = 'pending_mutations';

/**
 * Browser IndexedDB-backed persistence adapter for shared `OutboxQueue`.
 * Falls back safely to an in-memory map if IndexedDB is unavailable in constrained webviews or tests.
 */
export function createIndexedDbOutboxAdapter(dbName = DB_NAME): OutboxStorageAdapter {
  let memoryFallback: readonly QueuedOutboxEntry[] = [];

  async function openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') {
      return null;
    }
    return new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  return {
    async load(): Promise<readonly QueuedOutboxEntry[]> {
      const db = await openDb();
      if (!db) {
        return [...memoryFallback];
      }
      return new Promise<readonly QueuedOutboxEntry[]>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const store = tx.objectStore(STORE_NAME);
          const req = store.get(QUEUE_KEY);
          req.onsuccess = () => {
            const val = req.result;
            db.close();
            resolve(Array.isArray(val) ? (val as QueuedOutboxEntry[]) : []);
          };
          req.onerror = () => {
            db.close();
            resolve([...memoryFallback]);
          };
        } catch {
          db.close();
          resolve([...memoryFallback]);
        }
      });
    },

    async save(entries: readonly QueuedOutboxEntry[]): Promise<void> {
      memoryFallback = [...entries];
      const db = await openDb();
      if (!db) {
        return;
      }
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          store.put([...entries], QUEUE_KEY);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => {
            db.close();
            resolve();
          };
        } catch {
          db.close();
          resolve();
        }
      });
    },
  };
}

export class WebOutboxService {
  private readonly queue: OutboxQueue;

  constructor(adapter: OutboxStorageAdapter = createIndexedDbOutboxAdapter()) {
    this.queue = new OutboxQueue(adapter);
  }

  enqueue(mutation: OutboxMutation): Promise<{ readonly enqueued: boolean }> {
    return this.queue.enqueue(mutation);
  }

  list(): Promise<readonly QueuedOutboxEntry[]> {
    return this.queue.list();
  }

  remove(clientMutationId: string): Promise<boolean> {
    return this.queue.remove(clientMutationId);
  }

  retry(clientMutationId: string): Promise<boolean> {
    return this.queue.retry(clientMutationId);
  }

  flush(dispatcher: OutboxDispatcher): Promise<FlushSummary> {
    return this.queue.flush(dispatcher);
  }
}
