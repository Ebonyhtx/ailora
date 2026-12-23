import type { DatabaseSync } from 'node:sqlite';
import { safeJsonParse } from '@ailora/protocol';
import { withImmediateTxIfNeeded } from './tx.js';

/**
 * CJK-friendly search projections for messages and claims (ADR-0077).
 *
 * SQLite FTS5's `unicode61` tokenizer treats a continuous Han run as one token, so
 * unspaced Chinese queries cannot match. We project each text into:
 * - `body_text`: overlapping Han bigrams (single-chars for 1-character runs) plus
 *   lower-cased Latin/number words, preserving token order for phrase matching;
 * - `unigrams`: individual Han characters for explicit single-character fallback.
 *
 * The projection tables are derived state. SQL triggers record changed ids in
 * `search_index_pending`; `flushSearchIndex` / `rebuildSearchIndex` apply them inside
 * `BEGIN IMMEDIATE` (or the caller's active transaction).
 */

const PENDING_BATCH_SIZE = 500;
const DEFAULT_MAX_QUERY_TOKENS = 8;
const HAN_RE = /\p{Script=Han}/u;
const WORD_RE = /[\p{L}\p{N}\p{M}]/u;

function isHanChar(char: string): boolean {
  return HAN_RE.test(char);
}

function isWordChar(char: string): boolean {
  return !isHanChar(char) && WORD_RE.test(char);
}

export interface SearchIndexColumns {
  readonly bodyText: string;
  readonly unigrams: string;
}

/** Projects arbitrary text into FTS-indexable bigram/unigram token streams. */
export function buildSearchIndexColumns(text: string): SearchIndexColumns {
  const body: string[] = [];
  const unigrams: string[] = [];
  const chars = Array.from(text);
  let run: string[] = [];
  let runKind: 'han' | 'word' | null = null;

  const flush = (): void => {
    if (run.length === 0) return;
    if (runKind === 'han') {
      if (run.length === 1) {
        body.push(run[0]!);
      } else {
        for (let index = 0; index < run.length - 1; index += 1) {
          body.push(`${run[index]!}${run[index + 1]!}`);
        }
      }
      for (const char of run) unigrams.push(char);
    } else if (runKind === 'word') {
      body.push(run.join('').toLowerCase());
    }
    run = [];
    runKind = null;
  };

  for (const char of chars) {
    const kind = isHanChar(char) ? 'han' : isWordChar(char) ? 'word' : null;
    if (!kind) {
      flush();
      continue;
    }
    if (runKind && runKind !== kind) flush();
    runKind = kind;
    run.push(char);
  }
  flush();

  return { bodyText: body.join(' '), unigrams: unigrams.join(' ') };
}

function buildQueryClause(token: string): string | null {
  const chars = Array.from(token);
  if (chars.length === 1 && isHanChar(chars[0]!)) {
    return `{unigrams} : "${chars[0]!}"`;
  }

  const bodyTokens: string[] = [];
  let index = 0;
  while (index < chars.length) {
    const char = chars[index]!;
    if (isHanChar(char)) {
      let end = index + 1;
      while (end < chars.length && isHanChar(chars[end]!)) end += 1;
      const run = chars.slice(index, end);
      if (run.length === 1) {
        bodyTokens.push(run[0]!);
      } else {
        for (let cursor = 0; cursor < run.length - 1; cursor += 1) {
          bodyTokens.push(`${run[cursor]!}${run[cursor + 1]!}`);
        }
      }
      index = end;
      continue;
    }
    if (isWordChar(char)) {
      let end = index + 1;
      while (end < chars.length && isWordChar(chars[end]!)) end += 1;
      bodyTokens.push(chars.slice(index, end).join('').toLowerCase());
      index = end;
      continue;
    }
    index += 1;
  }

  if (bodyTokens.length === 0) return null;
  return `{body_text} : "${bodyTokens.join(' ')}"`;
}

/**
 * Builds an FTS5 MATCH expression from a user query with the same whitespace-token OR
 * semantics as the legacy recall code, but with Han runs converted to bigram phrases.
 */
export function buildSearchFtsQuery(
  raw: string,
  options?: { readonly maxTokens?: number | undefined },
): string | null {
  const maxTokens = Math.max(
    1,
    Math.min(16, Math.floor(options?.maxTokens ?? DEFAULT_MAX_QUERY_TOKENS)),
  );
  const tokens = raw
    .replace(/[^\p{L}\p{N}_]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, maxTokens);
  const clauses: string[] = [];
  for (const token of tokens) {
    const clause = buildQueryClause(token);
    if (clause) clauses.push(`(${clause})`);
  }
  if (clauses.length === 0) return null;
  return clauses.join(' OR ');
}

function hasSearchIndexTables(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM sqlite_master
       WHERE type IN ('table', 'view')
         AND name IN ('messages_search_fts', 'claims_search_fts', 'search_index_pending')`,
    )
    .get() as { cnt: number } | undefined;
  return (row?.cnt ?? 0) === 3;
}

function extractMessageText(contentJson: string): string {
  const parsed = safeJsonParse<{ text?: unknown; blocks?: unknown }>(contentJson);
  const text = typeof parsed?.text === 'string' ? parsed.text : '';
  if (text.trim()) return text.replace(/\s+/g, ' ').trim();

  // Deliverable-only messages keep text empty and carry titles in content blocks; the
  // legacy `messages_fts` projection indexed those titles, so mirror that here.
  const parts: string[] = [];
  const pushTitle = (value: unknown): void => {
    if (typeof value === 'string' && value.trim()) parts.push(value.trim());
  };
  if (Array.isArray(parsed?.blocks)) {
    for (const block of parsed.blocks) {
      if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
      const record = block as Record<string, unknown>;
      pushTitle(record['title']);
      if (Array.isArray(record['items'])) {
        for (const item of record['items']) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          pushTitle((item as Record<string, unknown>)['title']);
        }
      }
    }
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

interface PendingRow {
  readonly entity_kind: string;
  readonly entity_id: string;
}

interface MessageProjectionRow {
  readonly id: string;
  readonly thread_id: string;
  readonly role: string;
  readonly content_json: string;
}

interface ClaimProjectionRow {
  readonly id: string;
  readonly topic: string;
  readonly text: string;
  readonly status: string;
}

function drainPendingRows(db: DatabaseSync): number {
  let processed = 0;
  const pendingStmt = db.prepare(
    `SELECT entity_kind, entity_id FROM search_index_pending
     ORDER BY entity_kind ASC, entity_id ASC LIMIT ?`,
  );
  const deletePending = db.prepare(
    'DELETE FROM search_index_pending WHERE entity_kind = ? AND entity_id = ?',
  );
  const selectMessage = db.prepare(
    'SELECT id, thread_id, role, content_json FROM messages WHERE id = ?',
  );
  const deleteMessageFts = db.prepare('DELETE FROM messages_search_fts WHERE message_id = ?');
  const insertMessageFts = db.prepare(
    `INSERT INTO messages_search_fts (message_id, thread_id, body_text, unigrams)
     VALUES (?, ?, ?, ?)`,
  );
  const selectClaim = db.prepare('SELECT id, topic, text, status FROM claims WHERE id = ?');
  const deleteClaimFts = db.prepare('DELETE FROM claims_search_fts WHERE claim_id = ?');
  const insertClaimFts = db.prepare(
    `INSERT INTO claims_search_fts (claim_id, body_text, unigrams)
     VALUES (?, ?, ?)`,
  );

  for (;;) {
    const batch = pendingStmt.all(PENDING_BATCH_SIZE) as unknown as PendingRow[];
    if (batch.length === 0) break;
    for (const item of batch) {
      if (item.entity_kind === 'message') {
        deleteMessageFts.run(item.entity_id);
        const row = selectMessage.get(item.entity_id) as unknown as
          MessageProjectionRow | undefined;
        if (row && (row.role === 'user' || row.role === 'ailora')) {
          const text = extractMessageText(row.content_json);
          if (text) {
            const columns = buildSearchIndexColumns(text);
            if (columns.bodyText || columns.unigrams) {
              insertMessageFts.run(row.id, row.thread_id, columns.bodyText, columns.unigrams);
            }
          }
        }
      } else if (item.entity_kind === 'claim') {
        deleteClaimFts.run(item.entity_id);
        const row = selectClaim.get(item.entity_id) as unknown as ClaimProjectionRow | undefined;
        if (row && row.status === 'active') {
          const text = `${row.topic} ${row.text.trim()}`.trim();
          if (text) {
            const columns = buildSearchIndexColumns(text);
            if (columns.bodyText || columns.unigrams) {
              insertClaimFts.run(row.id, columns.bodyText, columns.unigrams);
            }
          }
        }
      }
      deletePending.run(item.entity_kind, item.entity_id);
      processed += 1;
    }
    if (batch.length < PENDING_BATCH_SIZE) break;
  }
  return processed;
}

/**
 * Applies trigger-queued index changes. Safe to call before reads; joins an active
 * `BEGIN IMMEDIATE` transaction or opens one when needed. No-op before migration 0043.
 */
export function flushSearchIndex(db: DatabaseSync): number {
  if (!hasSearchIndexTables(db)) return 0;
  const hasPending = db.prepare('SELECT 1 AS present FROM search_index_pending LIMIT 1').get() as
    { present: number } | undefined;
  if (!hasPending) return 0;
  return withImmediateTxIfNeeded(db, () => drainPendingRows(db));
}

/** Clears and rebuilds both projection tables from authoritative `messages`/`claims` rows. */
export function rebuildSearchIndex(db: DatabaseSync): number {
  if (!hasSearchIndexTables(db)) return 0;
  return withImmediateTxIfNeeded(db, () => {
    db.exec(`
      DELETE FROM messages_search_fts;
      DELETE FROM claims_search_fts;
      DELETE FROM search_index_pending;
      INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
        SELECT 'message', id FROM messages WHERE role IN ('user', 'ailora');
      INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
        SELECT 'claim', id FROM claims WHERE status = 'active';
    `);
    return drainPendingRows(db);
  });
}
