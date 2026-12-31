import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AGENT_MESSAGE_MAX_CONTENT_CHARS,
  AgentMessageDeliverableSchema,
  AgentMessageKindSchema,
  AgentMessageRoleSchema,
  AgentMessageSchema,
  AiloraError,
  safeJsonParse,
  type AgentMessage,
  type AgentMessageDeliverable,
  type AgentMessageKind,
  type AgentMessageRole,
} from '@ailora/protocol';
import { withImmediateTxIfNeeded } from './tx.js';

interface RawAgentMessageRow {
  readonly id: string;
  readonly thread_id: string;
  readonly run_id: string;
  readonly from_role: AgentMessageRole;
  readonly from_agent_id: string;
  readonly to_role: AgentMessageRole;
  readonly to_agent_id: string;
  readonly kind: AgentMessageKind;
  readonly content: string;
  readonly deliverables_json: string;
  readonly metadata_json: string;
  readonly created_at: string;
  readonly delivered_at: string | null;
}

export interface InsertAgentMessageInput {
  readonly id?: string | undefined;
  readonly threadId: string;
  readonly runId: string;
  readonly fromRole: AgentMessageRole;
  readonly fromAgentId: string;
  readonly toRole: AgentMessageRole;
  readonly toAgentId: string;
  readonly kind: AgentMessageKind;
  readonly content: string;
  readonly deliverables?: readonly AgentMessageDeliverable[] | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
  readonly createdAt?: string | undefined;
  readonly deliveredAt?: string | null | undefined;
}

export interface ListAgentMessagesOptions {
  readonly limit?: number | undefined;
  readonly toRole?: AgentMessageRole | undefined;
  readonly undeliveredOnly?: boolean | undefined;
}

function clampLimit(limit: number | undefined, fallback: number, max = 200): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(limit)));
}

function rowToAgentMessage(row: RawAgentMessageRow): AgentMessage {
  const parsedDeliverables = safeJsonParse<unknown>(row.deliverables_json);
  const deliverables = Array.isArray(parsedDeliverables)
    ? parsedDeliverables
        .map((entry) => AgentMessageDeliverableSchema.safeParse(entry))
        .filter((res) => res.success)
        .map((res) => res.data)
    : [];
  const parsedMetadata = safeJsonParse<unknown>(row.metadata_json);
  const metadata =
    parsedMetadata && typeof parsedMetadata === 'object' && !Array.isArray(parsedMetadata)
      ? (parsedMetadata as Record<string, unknown>)
      : undefined;

  return AgentMessageSchema.parse({
    id: row.id,
    thread_id: row.thread_id,
    run_id: row.run_id,
    from_role: row.from_role,
    from_agent_id: row.from_agent_id,
    to_role: row.to_role,
    to_agent_id: row.to_agent_id,
    kind: row.kind,
    content: row.content,
    deliverables,
    ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
    created_at: row.created_at,
    delivered_at: row.delivered_at,
  });
}

/**
 * Atomically inserts a persistent bidirectional `agent_messages` row (`main <-> subagent`)
 * inside `BEGIN IMMEDIATE` (ADR-0123 Pillar C).
 */
export function insertAgentMessage(
  db: DatabaseSync,
  input: InsertAgentMessageInput,
): AgentMessage {
  const threadId = input.threadId.trim();
  const runId = input.runId.trim();
  const fromAgentId = input.fromAgentId.trim();
  const toAgentId = input.toAgentId.trim();
  if (!threadId || !runId || !fromAgentId || !toAgentId) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'threadId, runId, fromAgentId, and toAgentId are required for agent_messages',
    );
  }
  const fromRole = AgentMessageRoleSchema.parse(input.fromRole);
  const toRole = AgentMessageRoleSchema.parse(input.toRole);
  const kind = AgentMessageKindSchema.parse(input.kind);
  const content = input.content.trim();
  if (!content || content.length > AGENT_MESSAGE_MAX_CONTENT_CHARS) {
    throw new AiloraError(
      'ERR_VALIDATION',
      `agent_messages.content must be 1-${AGENT_MESSAGE_MAX_CONTENT_CHARS} chars`,
    );
  }
  const deliverables = (input.deliverables ?? []).map((item) =>
    AgentMessageDeliverableSchema.parse(item),
  );
  if (deliverables.length > 32) {
    throw new AiloraError('ERR_VALIDATION', 'agent_messages.deliverables allows at most 32 items');
  }
  const metadata = input.metadata ?? {};
  const id = input.id?.trim() || `amsg_${randomUUID()}`;
  const createdAt = input.createdAt ?? new Date().toISOString();
  const deliveredAt = input.deliveredAt ?? null;

  return withImmediateTxIfNeeded(db, () => {
    db.prepare(
      `INSERT INTO agent_messages (
         id, thread_id, run_id, from_role, from_agent_id, to_role, to_agent_id,
         kind, content, deliverables_json, metadata_json, created_at, delivered_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      threadId,
      runId,
      fromRole,
      fromAgentId,
      toRole,
      toAgentId,
      kind,
      content,
      JSON.stringify(deliverables),
      JSON.stringify(metadata),
      createdAt,
      deliveredAt,
    );
    const stored = db.prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as
      RawAgentMessageRow | undefined;
    if (!stored) {
      throw new AiloraError('ERR_TX_INVARIANT', `Missing agent_messages row "${id}" after insert`);
    }
    return rowToAgentMessage(stored);
  });
}

/**
 * Atomically drains all undelivered `agent_messages` addressed to `toRole` for a given `runId`,
 * marking `delivered_at` inside `BEGIN IMMEDIATE` so step-boundary delivery is exact-once.
 */
export function drainUndeliveredAgentMessages(
  db: DatabaseSync,
  runId: string,
  toRole: AgentMessageRole,
  nowIso = new Date().toISOString(),
  limit = 32,
): readonly AgentMessage[] {
  const safeLimit = clampLimit(limit, 32, 100);
  const parsedToRole = AgentMessageRoleSchema.parse(toRole);

  return withImmediateTxIfNeeded(db, () => {
    const rows = db
      .prepare(
        `SELECT * FROM agent_messages
         WHERE run_id = ? AND to_role = ? AND delivered_at IS NULL
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(runId, parsedToRole, safeLimit) as unknown as RawAgentMessageRow[];
    if (rows.length === 0) return [];

    const markStmt = db.prepare(
      'UPDATE agent_messages SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL',
    );
    const selectStmt = db.prepare('SELECT * FROM agent_messages WHERE id = ?');
    const drained: AgentMessage[] = [];
    for (const row of rows) {
      const res = markStmt.run(nowIso, row.id);
      if (Number(res.changes ?? 0) > 0) {
        const updated = selectStmt.get(row.id) as RawAgentMessageRow | undefined;
        if (updated) drained.push(rowToAgentMessage(updated));
      }
    }
    return drained;
  });
}

export function markAgentMessagesDelivered(
  db: DatabaseSync,
  ids: readonly string[],
  nowIso = new Date().toISOString(),
): number {
  const cleanIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (cleanIds.length === 0) return 0;
  return withImmediateTxIfNeeded(db, () => {
    const stmt = db.prepare(
      'UPDATE agent_messages SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL',
    );
    let updated = 0;
    for (const id of cleanIds) {
      const res = stmt.run(nowIso, id);
      updated += Number(res.changes ?? 0);
    }
    return updated;
  });
}

export function listAgentMessagesByRun(
  db: DatabaseSync,
  runId: string,
  options?: ListAgentMessagesOptions | undefined,
): readonly AgentMessage[] {
  const limit = clampLimit(options?.limit, 100, 500);
  const clauses: string[] = ['run_id = ?'];
  const params: Array<string | number> = [runId];
  if (options?.toRole) {
    clauses.push('to_role = ?');
    params.push(AgentMessageRoleSchema.parse(options.toRole));
  }
  if (options?.undeliveredOnly) {
    clauses.push('delivered_at IS NULL');
  }
  const rows = db
    .prepare(
      `SELECT * FROM agent_messages
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at ASC, rowid ASC
       LIMIT ?`,
    )
    .all(...params, limit) as unknown as RawAgentMessageRow[];
  return rows.map(rowToAgentMessage);
}

export function listAgentMessagesByThread(
  db: DatabaseSync,
  threadId: string,
  options?: ListAgentMessagesOptions | undefined,
): readonly AgentMessage[] {
  const limit = clampLimit(options?.limit, 100, 500);
  const clauses: string[] = ['thread_id = ?'];
  const params: Array<string | number> = [threadId];
  if (options?.toRole) {
    clauses.push('to_role = ?');
    params.push(AgentMessageRoleSchema.parse(options.toRole));
  }
  if (options?.undeliveredOnly) {
    clauses.push('delivered_at IS NULL');
  }
  const rows = db
    .prepare(
      `SELECT * FROM agent_messages
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(...params, limit) as unknown as RawAgentMessageRow[];
  return rows.map(rowToAgentMessage);
}

export function countUndeliveredAgentMessages(
  db: DatabaseSync,
  runId: string,
  toRole: AgentMessageRole,
): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM agent_messages
       WHERE run_id = ? AND to_role = ? AND delivered_at IS NULL`,
    )
    .get(runId, AgentMessageRoleSchema.parse(toRole)) as { cnt: number } | undefined;
  return Number(row?.cnt ?? 0);
}

export function getAgentMessageById(db: DatabaseSync, id: string): AgentMessage | null {
  const row = db.prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as
    RawAgentMessageRow | undefined;
  return row ? rowToAgentMessage(row) : null;
}

/** Convenience stateful wrapper around the STRICT `agent_messages` SQLite store. */
export class AgentMessagesStore {
  constructor(private readonly db: DatabaseSync) {}

  insertAgentMessage(input: InsertAgentMessageInput): AgentMessage {
    return insertAgentMessage(this.db, input);
  }

  drainUndeliveredAgentMessages(
    runId: string,
    toRole: AgentMessageRole,
    nowIso?: string,
    limit?: number,
  ): readonly AgentMessage[] {
    return drainUndeliveredAgentMessages(this.db, runId, toRole, nowIso, limit);
  }

  markAgentMessagesDelivered(ids: readonly string[], nowIso?: string): number {
    return markAgentMessagesDelivered(this.db, ids, nowIso);
  }

  listAgentMessagesByRun(
    runId: string,
    options?: ListAgentMessagesOptions,
  ): readonly AgentMessage[] {
    return listAgentMessagesByRun(this.db, runId, options);
  }

  listAgentMessagesByThread(
    threadId: string,
    options?: ListAgentMessagesOptions,
  ): readonly AgentMessage[] {
    return listAgentMessagesByThread(this.db, threadId, options);
  }

  countUndeliveredAgentMessages(runId: string, toRole: AgentMessageRole): number {
    return countUndeliveredAgentMessages(this.db, runId, toRole);
  }

  getAgentMessageById(id: string): AgentMessage | null {
    return getAgentMessageById(this.db, id);
  }
}
