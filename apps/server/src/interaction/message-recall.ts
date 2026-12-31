import type { DatabaseSync } from 'node:sqlite';
import { safeJsonParse, wrapUntrustedExternalContent } from '@ailora/protocol';
import { buildSearchFtsQuery, flushSearchIndex } from '../db/index.js';
import { parseInboundEmailTurnSource } from './agent-core.js';
import { formatMessageLocalTime } from './message-time.js';

export const MAX_RECALL_MESSAGE_CHARS = 32_000;

export interface RecallMessagesInput {
  readonly db: DatabaseSync;
  readonly threadId: string;
  readonly timeZone: string;
  readonly query?: string | undefined;
  readonly messageId?: string | undefined;
  readonly after?: string | undefined;
  readonly before?: string | undefined;
  readonly limit?: number | undefined;
  readonly scope?: 'thread' | 'all' | undefined;
  /** Maximum returned characters per message (default 800; exact message recall can raise it). */
  readonly maxTextChars?: number | undefined;
}

export interface RecalledMessage {
  readonly id: string;
  readonly thread_id: string;
  readonly role: 'user' | 'ailora';
  readonly created_at: string;
  readonly local_time: string;
  readonly text: string;
}

interface MessageRow {
  readonly id: string;
  readonly thread_id: string;
  readonly role: string;
  readonly content_json: string;
  readonly created_at: string;
}

function extractRecallText(contentJson: string, maxTextChars: number): string {
  const parsed = safeJsonParse<{ text?: string; email_source?: unknown }>(contentJson);
  const raw = (parsed.text ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const bounded = raw.length > maxTextChars ? `${raw.slice(0, maxTextChars)}…` : raw;
  const emailSource = parseInboundEmailTurnSource(parsed.email_source);
  if (emailSource) {
    return wrapUntrustedExternalContent(`email://inbound/${emailSource.inbound_id}`, bounded, {
      maxContentChars: maxTextChars,
    });
  }
  return bounded;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Read-only conversation recall for the dialogue layer.
 *
 * The UI intentionally renders no per-bubble timestamps, but the model must be
 * able to answer "when did I send that?" from the durable message ledger. This
 * helper searches only user/ailora dialogue rows, never cards or other threads
 * unless the caller explicitly opts into `scope: 'all'`.
 */
export function recallMessages(input: RecallMessagesInput): RecalledMessage[] {
  // Apply any trigger-queued index updates before reading the CJK projection.
  flushSearchIndex(input.db);
  const scopeAll = input.scope === 'all';
  const limit = Math.max(1, Math.min(12, input.limit ?? 6));
  const where: string[] = ["role IN ('user', 'ailora')"];
  const params: Array<string | number> = [];

  if (!scopeAll) {
    where.push('thread_id = ?');
    params.push(input.threadId);
  } else {
    where.push(
      "NOT EXISTS (SELECT 1 FROM threads t WHERE t.id = messages.thread_id AND t.kind = 'workspace')",
    );
  }

  if (input.messageId) {
    where.push('id = ?');
    params.push(input.messageId);
  }

  if (input.after) {
    where.push('created_at >= ?');
    params.push(input.after);
  }
  if (input.before) {
    where.push('created_at <= ?');
    params.push(input.before);
  }

  const rows: MessageRow[] = [];
  const query = input.query?.trim();
  if (query) {
    const ftsQuery = buildSearchFtsQuery(query, { maxTokens: 6 });

    if (ftsQuery) {
      const ftsWhere = [
        ...where.map((clause) =>
          clause
            .replace(/^role /, 'm.role ')
            .replace(/^thread_id /, 'm.thread_id ')
            .replace(/^id /, 'm.id ')
            .replace(/^created_at /, 'm.created_at ')
            .replace(/messages\.thread_id/g, 'm.thread_id'),
        ),
        'messages_search_fts MATCH ?',
      ];
      const ftsParams = [...params, ftsQuery];
      const ftsRows = input.db
        .prepare(
          `SELECT m.id, m.thread_id, m.role, m.content_json, m.created_at
           FROM messages_search_fts
           JOIN messages m ON m.id = messages_search_fts.message_id
           WHERE ${ftsWhere.join(' AND ')}
           ORDER BY m.created_at DESC
           LIMIT ?`,
        )
        .all(...ftsParams, limit) as unknown as MessageRow[];
      rows.push(...ftsRows);
    }

    if (rows.length < limit) {
      const likeWhere = [...where, "content_json LIKE ? ESCAPE '\\'"];
      const likeRows = input.db
        .prepare(
          `SELECT id, thread_id, role, content_json, created_at
           FROM messages
           WHERE ${likeWhere.join(' AND ')}
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(...params, `%${escapeLike(query)}%`, limit) as unknown as MessageRow[];
      const seen = new Set(rows.map((row) => row.id));
      for (const row of likeRows) {
        if (!seen.has(row.id)) {
          rows.push(row);
          seen.add(row.id);
        }
      }
    }
  } else {
    rows.push(
      ...(input.db
        .prepare(
          `SELECT id, thread_id, role, content_json, created_at
           FROM messages
           WHERE ${where.join(' AND ')}
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .all(...params, limit) as unknown as MessageRow[]),
    );
  }

  const seen = new Set<string>();
  const results: RecalledMessage[] = [];
  const maxTextChars = Math.min(
    MAX_RECALL_MESSAGE_CHARS,
    Math.max(800, Math.floor(input.maxTextChars ?? 800)),
  );
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    if (row.role !== 'user' && row.role !== 'ailora') continue;
    const text = extractRecallText(row.content_json, maxTextChars);
    if (!text) continue;
    results.push({
      id: row.id,
      thread_id: row.thread_id,
      role: row.role,
      created_at: row.created_at,
      local_time: formatMessageLocalTime(row.created_at, input.timeZone),
      text,
    });
    if (results.length >= limit) break;
  }

  return results.sort((a, b) => a.created_at.localeCompare(b.created_at));
}
