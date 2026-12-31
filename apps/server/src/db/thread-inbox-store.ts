import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  ThreadInboxItemSchema,
  safeJsonParse,
  type ThreadInboxItem,
  type ThreadInboxKind,
  type ThreadInboxSenderRole,
  type ThreadInboxStatus,
} from '@ailora/protocol';
import { withImmediateTxIfNeeded } from './tx.js';

interface RawThreadInboxRow {
  readonly id: string;
  readonly thread_id: string;
  readonly kind: ThreadInboxKind;
  readonly status: ThreadInboxStatus;
  readonly sender_role: ThreadInboxSenderRole;
  readonly sender_id: string | null;
  readonly source_run_id: string | null;
  readonly source_message_id: string | null;
  readonly dedupe_key: string | null;
  readonly client_message_id: string | null;
  readonly payload_json: string;
  readonly priority: number;
  readonly attempt_count: number;
  readonly claimed_by: string | null;
  readonly claimed_at: string | null;
  readonly created_at: string;
  readonly processed_at: string | null;
  readonly error: string | null;
}

export interface EnqueueInboxItemInput {
  readonly id?: string | undefined;
  readonly threadId: string;
  readonly kind: ThreadInboxKind;
  readonly senderRole: ThreadInboxSenderRole;
  readonly senderId?: string | null | undefined;
  readonly sourceRunId?: string | null | undefined;
  readonly sourceMessageId?: string | null | undefined;
  readonly dedupeKey?: string | null | undefined;
  readonly clientMessageId?: string | null | undefined;
  readonly payload?: Record<string, unknown> | undefined;
  /**
   * Scheduling priority. Default `0` for ordinary messages; explicit user reminders pass
   * `REMINDER_INBOX_PRIORITY` (`100`) so they jump ahead with zero deferral.
   */
  readonly priority?: number | undefined;
  readonly nowIso?: string | undefined;
}

export interface EnqueueInboxItemResult {
  readonly item: ThreadInboxItem;
  readonly deduplicated: boolean;
}

export interface ListThreadInboxOptions {
  readonly statuses?: readonly ThreadInboxStatus[] | undefined;
  readonly limit?: number | undefined;
  readonly order?: 'priority' | 'chronological' | undefined;
}

export interface RecoverStaleInboxOptions {
  readonly staleAfterMs?: number | undefined;
  readonly nowMs?: number | undefined;
  /**
   * `'pending'` (default) releases stale processing items back to the pending queue.
   * `'failed'` transitions them to `'failed'` (e.g. startup restart reconciliation without
   * auto-resuming LLM turns).
   */
  readonly targetStatus?: 'pending' | 'failed' | undefined;
  readonly failureReason?: string | undefined;
}

export interface RecoverStaleInboxResult {
  readonly recoveredCount: number;
  readonly items: readonly ThreadInboxItem[];
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function clampLimit(limit: number | undefined, fallback: number, max = 200): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(limit)));
}

function rowToThreadInboxItem(row: RawThreadInboxRow): ThreadInboxItem {
  const parsedPayload = safeJsonParse<unknown>(row.payload_json);
  const payload =
    parsedPayload && typeof parsedPayload === 'object' && !Array.isArray(parsedPayload)
      ? (parsedPayload as Record<string, unknown>)
      : {};
  return ThreadInboxItemSchema.parse({
    id: row.id,
    thread_id: row.thread_id,
    kind: row.kind,
    status: row.status,
    sender_role: row.sender_role,
    sender_id: row.sender_id,
    source_run_id: row.source_run_id,
    source_message_id: row.source_message_id,
    dedupe_key: row.dedupe_key,
    client_message_id: row.client_message_id,
    payload,
    priority: row.priority,
    attempt_count: row.attempt_count,
    claimed_by: row.claimed_by,
    claimed_at: row.claimed_at,
    created_at: row.created_at,
    processed_at: row.processed_at,
    error: row.error,
  });
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /UNIQUE constraint failed/i.test(err.message);
}

/**
 * Atomically enqueues a durable `thread_inbox` item (`user_message`, `subagent_message`, or
 * `routine_event`). Deduplicates idempotently by `(thread_id, dedupe_key)` and
 * `(thread_id, client_message_id)` and preserves explicit integer `priority` so high-priority
 * reminders (`REMINDER_INBOX_PRIORITY = 100`) jump ahead with zero deferral.
 */
export function enqueueInboxItem(
  db: DatabaseSync,
  input: EnqueueInboxItemInput,
): EnqueueInboxItemResult {
  const threadId = input.threadId.trim();
  if (!threadId) {
    throw new AiloraError('ERR_VALIDATION', 'threadId is required for thread_inbox');
  }
  const dedupeKey = normalizeOptionalString(input.dedupeKey);
  const clientMessageId = normalizeOptionalString(input.clientMessageId);
  const senderId = normalizeOptionalString(input.senderId);
  const sourceRunId = normalizeOptionalString(input.sourceRunId);
  const sourceMessageId = normalizeOptionalString(input.sourceMessageId);
  const priority =
    input.priority !== undefined && Number.isFinite(input.priority)
      ? Math.trunc(input.priority)
      : 0;
  const nowIso = input.nowIso ?? new Date().toISOString();
  const payloadJson = JSON.stringify(input.payload ?? {});

  return withImmediateTxIfNeeded(db, () => {
    const threadRow = db.prepare('SELECT id FROM threads WHERE id = ?').get(threadId) as
      { id: string } | undefined;
    if (!threadRow) {
      throw new AiloraError('ERR_NOT_FOUND', `Thread "${threadId}" not found`);
    }

    if (dedupeKey) {
      const existingByDedupe = db
        .prepare('SELECT * FROM thread_inbox WHERE thread_id = ? AND dedupe_key = ?')
        .get(threadId, dedupeKey) as RawThreadInboxRow | undefined;
      if (existingByDedupe) {
        return { item: rowToThreadInboxItem(existingByDedupe), deduplicated: true };
      }
    }

    if (clientMessageId) {
      const existingByClientMsg = db
        .prepare('SELECT * FROM thread_inbox WHERE thread_id = ? AND client_message_id = ?')
        .get(threadId, clientMessageId) as RawThreadInboxRow | undefined;
      if (existingByClientMsg) {
        return { item: rowToThreadInboxItem(existingByClientMsg), deduplicated: true };
      }
    }

    const id = normalizeOptionalString(input.id) ?? `inb_${randomUUID()}`;
    try {
      db.prepare(
        `INSERT INTO thread_inbox (
           id, thread_id, kind, status, sender_role, sender_id,
           source_run_id, source_message_id, dedupe_key, client_message_id,
           payload_json, priority, attempt_count, claimed_by, claimed_at,
           created_at, processed_at, error
         ) VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, NULL, NULL)`,
      ).run(
        id,
        threadId,
        input.kind,
        input.senderRole,
        senderId,
        sourceRunId,
        sourceMessageId,
        dedupeKey,
        clientMessageId,
        payloadJson,
        priority,
        nowIso,
      );
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        if (dedupeKey) {
          const raceRow = db
            .prepare('SELECT * FROM thread_inbox WHERE thread_id = ? AND dedupe_key = ?')
            .get(threadId, dedupeKey) as RawThreadInboxRow | undefined;
          if (raceRow) return { item: rowToThreadInboxItem(raceRow), deduplicated: true };
        }
        if (clientMessageId) {
          const raceRow = db
            .prepare('SELECT * FROM thread_inbox WHERE thread_id = ? AND client_message_id = ?')
            .get(threadId, clientMessageId) as RawThreadInboxRow | undefined;
          if (raceRow) return { item: rowToThreadInboxItem(raceRow), deduplicated: true };
        }
      }
      throw err;
    }

    const created = db.prepare('SELECT * FROM thread_inbox WHERE id = ?').get(id) as
      RawThreadInboxRow | undefined;
    if (!created) {
      throw new AiloraError('ERR_TX_INVARIANT', `Missing thread_inbox row "${id}" after insert`);
    }
    return { item: rowToThreadInboxItem(created), deduplicated: false };
  });
}

/**
 * Atomically claims the next batch of `pending` inbox items for a thread, ordered strictly by
 * `priority DESC, created_at ASC, rowid ASC` so `REMINDER_INBOX_PRIORITY = 100` reminders
 * always jump to the front while equal-priority messages preserve strict FIFO order.
 */
export function claimNextPendingBatch(
  db: DatabaseSync,
  threadId: string,
  claimerId: string,
  limit = 16,
  nowIso = new Date().toISOString(),
): readonly ThreadInboxItem[] {
  const cleanClaimer = claimerId.trim();
  if (!cleanClaimer) {
    throw new AiloraError('ERR_VALIDATION', 'claimerId is required to claim thread_inbox items');
  }
  const safeLimit = clampLimit(limit, 16, 100);

  return withImmediateTxIfNeeded(db, () => {
    const candidates = db
      .prepare(
        `SELECT * FROM thread_inbox
         WHERE thread_id = ? AND status = 'pending'
         ORDER BY priority DESC, created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(threadId, safeLimit) as unknown as RawThreadInboxRow[];

    if (candidates.length === 0) return [];

    const updateStmt = db.prepare(
      `UPDATE thread_inbox
       SET status = 'processing',
           claimed_by = ?,
           claimed_at = ?,
           attempt_count = attempt_count + 1,
           error = NULL
       WHERE id = ? AND status = 'pending'`,
    );
    const selectStmt = db.prepare('SELECT * FROM thread_inbox WHERE id = ?');

    const claimed: ThreadInboxItem[] = [];
    for (const candidate of candidates) {
      const res = updateStmt.run(cleanClaimer, nowIso, candidate.id);
      if (Number(res.changes ?? 0) > 0) {
        const updated = selectStmt.get(candidate.id) as RawThreadInboxRow | undefined;
        if (updated) claimed.push(rowToThreadInboxItem(updated));
      }
    }
    return claimed;
  });
}

/**
 * Non-blocking step-boundary drain for an active `AgentLoop`. Claims any newly arrived
 * `pending` items for `threadId` in strict `priority DESC, created_at ASC, rowid ASC` order
 * without aborting or superseding the running turn.
 */
export function drainPendingForStep(
  db: DatabaseSync,
  threadId: string,
  claimerId: string,
  options?: { readonly limit?: number | undefined; readonly nowIso?: string | undefined },
): readonly ThreadInboxItem[] {
  return claimNextPendingBatch(
    db,
    threadId,
    claimerId,
    clampLimit(options?.limit, 32, 100),
    options?.nowIso ?? new Date().toISOString(),
  );
}

/** Marks claimed inbox items as `processed` atomically inside `BEGIN IMMEDIATE`. */
export function markInboxItemsProcessed(
  db: DatabaseSync,
  ids: readonly string[],
  nowIso = new Date().toISOString(),
): number {
  const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return 0;

  return withImmediateTxIfNeeded(db, () => {
    const stmt = db.prepare(
      `UPDATE thread_inbox
       SET status = 'processed',
           processed_at = ?,
           error = NULL
       WHERE id = ? AND status IN ('pending', 'processing')`,
    );
    let updated = 0;
    for (const id of uniqueIds) {
      const res = stmt.run(nowIso, id);
      updated += Number(res.changes ?? 0);
    }
    return updated;
  });
}

/** Marks an inbox item as `failed` with a bounded error message. */
export function markInboxItemFailed(
  db: DatabaseSync,
  id: string,
  error: string,
  nowIso = new Date().toISOString(),
): boolean {
  const cleanId = id.trim();
  if (!cleanId) return false;
  const boundedError = (error || 'Inbox item processing failed').slice(0, 2000);

  return withImmediateTxIfNeeded(db, () => {
    const res = db
      .prepare(
        `UPDATE thread_inbox
         SET status = 'failed',
             processed_at = ?,
             error = ?
         WHERE id = ?`,
      )
      .run(nowIso, boundedError, cleanId);
    return Number(res.changes ?? 0) > 0;
  });
}

/**
 * Recovers stale `processing` rows left behind by an interrupted claimer or process crash.
 * When `claimerId` is provided, scopes strictly to rows held by that claimer; otherwise scans
 * all `processing` rows (optionally filtered by `staleAfterMs`).
 */
export function recoverStaleProcessingItems(
  db: DatabaseSync,
  claimerId?: string | undefined,
  options?: RecoverStaleInboxOptions | undefined,
): RecoverStaleInboxResult {
  const cleanClaimer = normalizeOptionalString(claimerId);
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const targetStatus = options?.targetStatus ?? 'pending';
  const staleCutoffIso =
    options?.staleAfterMs !== undefined && Number.isFinite(options.staleAfterMs)
      ? new Date(nowMs - Math.max(0, options.staleAfterMs)).toISOString()
      : null;

  return withImmediateTxIfNeeded(db, () => {
    const clauses: string[] = ["status = 'processing'"];
    const params: Array<string> = [];
    if (cleanClaimer) {
      clauses.push('claimed_by = ?');
      params.push(cleanClaimer);
    }
    if (staleCutoffIso) {
      clauses.push('(claimed_at IS NULL OR claimed_at <= ?)');
      params.push(staleCutoffIso);
    }

    const rows = db
      .prepare(
        `SELECT * FROM thread_inbox
         WHERE ${clauses.join(' AND ')}
         ORDER BY priority DESC, created_at ASC, rowid ASC`,
      )
      .all(...params) as unknown as RawThreadInboxRow[];

    if (rows.length === 0) {
      return { recoveredCount: 0, items: [] };
    }

    const selectStmt = db.prepare('SELECT * FROM thread_inbox WHERE id = ?');
    const items: ThreadInboxItem[] = [];

    if (targetStatus === 'failed') {
      const reason = (options?.failureReason ?? 'interrupted_on_restart').slice(0, 2000);
      const failStmt = db.prepare(
        `UPDATE thread_inbox
         SET status = 'failed',
             processed_at = ?,
             error = ?
         WHERE id = ? AND status = 'processing'`,
      );
      for (const row of rows) {
        const res = failStmt.run(nowIso, reason, row.id);
        if (Number(res.changes ?? 0) > 0) {
          const updated = selectStmt.get(row.id) as RawThreadInboxRow | undefined;
          if (updated) items.push(rowToThreadInboxItem(updated));
        }
      }
    } else {
      const resetStmt = db.prepare(
        `UPDATE thread_inbox
         SET status = 'pending',
             claimed_by = NULL,
             claimed_at = NULL
         WHERE id = ? AND status = 'processing'`,
      );
      for (const row of rows) {
        const res = resetStmt.run(row.id);
        if (Number(res.changes ?? 0) > 0) {
          const updated = selectStmt.get(row.id) as RawThreadInboxRow | undefined;
          if (updated) items.push(rowToThreadInboxItem(updated));
        }
      }
    }

    return { recoveredCount: items.length, items };
  });
}

export function listThreadInbox(
  db: DatabaseSync,
  threadId: string,
  options?: ListThreadInboxOptions | undefined,
): readonly ThreadInboxItem[] {
  const limit = clampLimit(options?.limit, 100, 500);
  const statuses = options?.statuses?.filter(Boolean) ?? [];
  const orderSql =
    options?.order === 'chronological'
      ? 'created_at ASC, rowid ASC'
      : 'priority DESC, created_at ASC, rowid ASC';

  if (statuses.length > 0) {
    const placeholders = statuses.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT * FROM thread_inbox
         WHERE thread_id = ? AND status IN (${placeholders})
         ORDER BY ${orderSql}
         LIMIT ?`,
      )
      .all(threadId, ...statuses, limit) as unknown as RawThreadInboxRow[];
    return rows.map(rowToThreadInboxItem);
  }

  const rows = db
    .prepare(
      `SELECT * FROM thread_inbox
       WHERE thread_id = ?
       ORDER BY ${orderSql}
       LIMIT ?`,
    )
    .all(threadId, limit) as unknown as RawThreadInboxRow[];
  return rows.map(rowToThreadInboxItem);
}

export function countPendingByThread(db: DatabaseSync, threadId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS cnt FROM thread_inbox WHERE thread_id = ? AND status = 'pending'")
    .get(threadId) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function getInboxItemById(db: DatabaseSync, id: string): ThreadInboxItem | null {
  const row = db.prepare('SELECT * FROM thread_inbox WHERE id = ?').get(id) as
    RawThreadInboxRow | undefined;
  return row ? rowToThreadInboxItem(row) : null;
}

export function findInboxItemByClientMessageId(
  db: DatabaseSync,
  threadId: string,
  clientMessageId: string,
): ThreadInboxItem | null {
  const cleanId = normalizeOptionalString(clientMessageId);
  if (!cleanId) return null;
  const row = db
    .prepare('SELECT * FROM thread_inbox WHERE thread_id = ? AND client_message_id = ?')
    .get(threadId, cleanId) as RawThreadInboxRow | undefined;
  return row ? rowToThreadInboxItem(row) : null;
}

export function listThreadsWithPendingInbox(db: DatabaseSync): readonly string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT thread_id
       FROM thread_inbox
       WHERE status = 'pending'
       ORDER BY priority DESC, created_at ASC`,
    )
    .all() as unknown as Array<{ thread_id: string }>;
  return rows.map((row) => row.thread_id);
}

/** Convenience stateful wrapper around the `thread_inbox` SQLite repository functions. */
export class ThreadInboxStore {
  constructor(private readonly db: DatabaseSync) {}

  enqueueInboxItem(input: EnqueueInboxItemInput): EnqueueInboxItemResult {
    return enqueueInboxItem(this.db, input);
  }

  claimNextPendingBatch(
    threadId: string,
    claimerId: string,
    limit?: number,
    nowIso?: string,
  ): readonly ThreadInboxItem[] {
    return claimNextPendingBatch(this.db, threadId, claimerId, limit, nowIso);
  }

  drainPendingForStep(
    threadId: string,
    claimerId: string,
    options?: { readonly limit?: number | undefined; readonly nowIso?: string | undefined },
  ): readonly ThreadInboxItem[] {
    return drainPendingForStep(this.db, threadId, claimerId, options);
  }

  markInboxItemsProcessed(ids: readonly string[], nowIso?: string): number {
    return markInboxItemsProcessed(this.db, ids, nowIso);
  }

  markInboxItemFailed(id: string, error: string, nowIso?: string): boolean {
    return markInboxItemFailed(this.db, id, error, nowIso);
  }

  recoverStaleProcessingItems(
    claimerId?: string,
    options?: RecoverStaleInboxOptions,
  ): RecoverStaleInboxResult {
    return recoverStaleProcessingItems(this.db, claimerId, options);
  }

  listThreadInbox(threadId: string, options?: ListThreadInboxOptions): readonly ThreadInboxItem[] {
    return listThreadInbox(this.db, threadId, options);
  }

  countPendingByThread(threadId: string): number {
    return countPendingByThread(this.db, threadId);
  }

  getInboxItemById(id: string): ThreadInboxItem | null {
    return getInboxItemById(this.db, id);
  }

  findInboxItemByClientMessageId(
    threadId: string,
    clientMessageId: string,
  ): ThreadInboxItem | null {
    return findInboxItemByClientMessageId(this.db, threadId, clientMessageId);
  }

  listThreadsWithPendingInbox(): readonly string[] {
    return listThreadsWithPendingInbox(this.db);
  }
}
