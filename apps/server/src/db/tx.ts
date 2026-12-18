import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { AiloraError, type EventType } from '@ailora/protocol';

const activeImmediateTx = new WeakSet<DatabaseSync>();
interface TxHookSet {
  readonly commit: Array<() => void>;
  readonly rollback: Array<() => void>;
}
const activeTxHooks = new WeakMap<DatabaseSync, TxHookSet>();

function runHooks(hooks: readonly (() => void)[]): void {
  for (const hook of hooks) {
    try {
      hook();
    } catch {
      // Post-commit / rollback hooks are best-effort; transaction outcome remains primary.
    }
  }
}

/** Registers a best-effort filesystem/cleanup action to run after the enclosing tx commits. */
export function onImmediateTxCommit(db: DatabaseSync, fn: () => void): void {
  const hooks = activeTxHooks.get(db);
  if (!hooks)
    throw new AiloraError('ERR_TX_INVARIANT', 'onImmediateTxCommit requires an active transaction');
  hooks.commit.push(fn);
}

/** Registers a best-effort compensating action to run if the enclosing tx rolls back. */
export function onImmediateTxRollback(db: DatabaseSync, fn: () => void): void {
  const hooks = activeTxHooks.get(db);
  if (!hooks)
    throw new AiloraError(
      'ERR_TX_INVARIANT',
      'onImmediateTxRollback requires an active transaction',
    );
  hooks.rollback.push(fn);
}

/**
 * Executes a synchronous SQLite mutation inside `BEGIN IMMEDIATE ... COMMIT` (`docs/10` Section 3).
 * Prevents nested transaction mistakes cleanly and rolls back deterministically on failure.
 */
export function withImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
  if (activeImmediateTx.has(db)) {
    throw new AiloraError(
      'ERR_TX_INVARIANT',
      'Nested withImmediateTx calls are forbidden; compose inside the enclosing transaction',
    );
  }

  db.exec('BEGIN IMMEDIATE');
  activeImmediateTx.add(db);
  const hooks: TxHookSet = { commit: [], rollback: [] };
  activeTxHooks.set(db, hooks);
  let committed = false;
  try {
    const result = fn();
    db.exec('COMMIT');
    committed = true;
    activeImmediateTx.delete(db);
    activeTxHooks.delete(db);
    runHooks(hooks.commit);
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Original error preserves root cause if SQLite already auto-aborted the transaction.
    }
    activeImmediateTx.delete(db);
    activeTxHooks.delete(db);
    runHooks(hooks.rollback);
    throw error;
  } finally {
    if (!committed) {
      activeImmediateTx.delete(db);
      activeTxHooks.delete(db);
    }
  }
}

export function isInImmediateTx(db: DatabaseSync): boolean {
  return activeImmediateTx.has(db);
}

/**
 * Joins the active `BEGIN IMMEDIATE` transaction when one is open, or opens a new one.
 * Shared helpers use this so callers can compose them atomically without nesting transactions.
 */
export function withImmediateTxIfNeeded<T>(db: DatabaseSync, fn: () => T): T {
  if (activeImmediateTx.has(db)) {
    return fn();
  }
  return withImmediateTx(db, fn);
}

export function assertInImmediateTx(db: DatabaseSync): void {
  if (!activeImmediateTx.has(db)) {
    throw new AiloraError(
      'ERR_TX_INVARIANT',
      'Multi-table mutation attempted outside BEGIN IMMEDIATE transaction',
    );
  }
}

export interface AuditLogInput {
  readonly actor: string;
  readonly plane:
    'interaction' | 'orchestrator' | 'capabilities' | 'steward' | 'approval' | 'vault' | 'db';
  readonly action: string;
  readonly targetRef?: string | null | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
  readonly timestamp?: string | undefined;
}

export function appendAuditLog(db: DatabaseSync, input: AuditLogInput): string {
  const id = `aud_${randomUUID()}`;
  const timestamp = input.timestamp ?? new Date().toISOString();
  db.prepare(
    `INSERT INTO audit_logs (id, timestamp, actor, plane, action, target_ref, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    timestamp,
    input.actor,
    input.plane,
    input.action,
    input.targetRef ?? null,
    JSON.stringify(input.metadata ?? {}),
  );
  return id;
}

export interface EventLogInput {
  readonly eventType: EventType;
  readonly entityType: string;
  readonly entityId: string;
  readonly payload: Record<string, unknown>;
  readonly isTombstone?: boolean | undefined;
  readonly createdAt?: string | undefined;
}

export function appendEventLog(db: DatabaseSync, input: EventLogInput): number {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const res = db
    .prepare(
      `INSERT INTO event_log (event_type, entity_type, entity_id, payload_json, is_tombstone, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.eventType,
      input.entityType,
      input.entityId,
      JSON.stringify(input.payload),
      input.isTombstone ? 1 : 0,
      createdAt,
    );
  return Number(res.lastInsertRowid);
}
