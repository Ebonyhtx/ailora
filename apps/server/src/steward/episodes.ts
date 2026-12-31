import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { safeJsonParse } from '@ailora/protocol';
import { projectModelText, type ModelGateway } from '../llm/index.js';
import { MAX_CONTEXT_EPISODES, estimateTextTokens } from './context-budget.js';

export type EpisodeSource = 'model' | 'extractive' | 'legacy_import';

export interface EpisodeSections {
  readonly constraints: string;
  readonly decisions: string;
  readonly facts: string;
  readonly timeline: string;
}

export interface EpisodeCoverage {
  readonly from_message_id: string | null;
  readonly to_message_id: string;
  readonly from_rowid: number | null;
  readonly to_rowid: number;
  readonly from_created_at: string | null;
  readonly to_created_at: string | null;
}

export interface EpisodeSummaryJson {
  readonly schema_version: 1;
  readonly structured: boolean;
  readonly legacy_summary_id?: string;
  readonly sections: EpisodeSections;
  readonly coverage: EpisodeCoverage;
}

export interface EpisodeEntitiesJson {
  readonly schema_version: 1;
  readonly status: 'verified' | 'backfilled' | 'extractive_only' | 'legacy_unverified';
  readonly entities: readonly string[];
  readonly missing_in_summary?: readonly string[];
}

export interface ThreadEpisodeRow {
  readonly id: string;
  readonly thread_id: string;
  readonly seq: number;
  readonly from_message_id: string | null;
  readonly to_message_id: string;
  readonly from_rowid: number | null;
  readonly to_rowid: number;
  readonly summary_md: string;
  readonly summary_json: string;
  readonly entities_json: string;
  readonly source: EpisodeSource;
  readonly episode_hash: string;
  readonly created_at: string;
}

export interface EpisodeWriteInput {
  readonly id: string;
  readonly thread_id: string;
  readonly seq: number;
  readonly from_message_id: string | null;
  readonly to_message_id: string;
  readonly from_rowid: number | null;
  readonly to_rowid: number;
  readonly summary_md: string;
  readonly summary_json: string;
  readonly entities_json: string;
  readonly source: EpisodeSource;
  readonly created_at: string;
  readonly episode_hash?: string | undefined;
}

export interface EpisodeBlockMessage {
  readonly rowid: number;
  readonly id: string;
  readonly role: 'user' | 'ailora';
  readonly text: string;
  readonly createdAt: string;
}

export interface EpisodeBuildResult {
  readonly summary_md: string;
  readonly summary_json: string;
  readonly entities_json: string;
  readonly source: EpisodeSource;
  readonly token_count: number;
}

export interface EpisodeBoundary {
  readonly kind: 'rowid' | 'created_at' | 'start';
  readonly rowid?: number;
  readonly createdAt?: string;
}

export interface RawMessageRow {
  readonly rowid: number;
  readonly id: string;
  readonly role: 'user' | 'ailora' | 'card';
  readonly content_json: string;
  readonly created_at: string;
}

export interface HydratedPinnedFact {
  readonly kind: 'claim' | 'routine';
  readonly entityId: string;
  readonly label: string;
  readonly text: string;
  readonly sourceQuote: string | null;
}

const EPISODE_CHUNK_TOKEN_BUDGET = 12_000;
const EPISODE_HASH_SCHEMA = 'ailora.episode.v1';
const MAX_PINNED_FACT_DISPLAY_CHARS = 1200;

function parseJsonObject<T>(raw: string): T | null {
  const parsed = safeJsonParse<T>(raw);
  return parsed && typeof parsed === 'object' ? parsed : null;
}

/**
 * Canonical hash preimage shared with migration 0037's SQL expression.
 * Every field is length-prefixed with its UTF-8 byte length (`Buffer.byteLength`),
 * matching SQLite's `length(CAST(value AS BLOB))`.
 */
export function canonicalEpisodeHashPreimage(input: {
  readonly id: string;
  readonly thread_id: string;
  readonly seq: number;
  readonly from_message_id: string | null;
  readonly to_message_id: string;
  readonly from_rowid: number | null;
  readonly to_rowid: number;
  readonly summary_md: string;
  readonly summary_json: string;
  readonly entities_json: string;
  readonly source: EpisodeSource;
  readonly created_at: string;
}): string {
  const fields: ReadonlyArray<readonly [string, string]> = [
    ['schema', EPISODE_HASH_SCHEMA],
    ['id', input.id],
    ['thread_id', input.thread_id],
    ['seq', String(input.seq)],
    ['from_message_id', input.from_message_id ?? ''],
    ['from_rowid', input.from_rowid === null ? '' : String(input.from_rowid)],
    ['to_message_id', input.to_message_id],
    ['to_rowid', String(input.to_rowid)],
    ['summary_md', input.summary_md],
    ['summary_json', input.summary_json],
    ['entities_json', input.entities_json],
    ['source', input.source],
    ['created_at', input.created_at],
  ];
  return fields
    .map(([key, value]) => `${key}:${Buffer.byteLength(value, 'utf8')}:${value}`)
    .join('\n');
}

export function computeEpisodeHash(input: {
  readonly id: string;
  readonly thread_id: string;
  readonly seq: number;
  readonly from_message_id: string | null;
  readonly to_message_id: string;
  readonly from_rowid: number | null;
  readonly to_rowid: number;
  readonly summary_md: string;
  readonly summary_json: string;
  readonly entities_json: string;
  readonly source: EpisodeSource;
  readonly created_at: string;
}): string {
  return createHash('sha256').update(canonicalEpisodeHashPreimage(input), 'utf8').digest('hex');
}

export function parseEpisodeSummaryJson(raw: string): EpisodeSummaryJson | null {
  const parsed = parseJsonObject<Partial<EpisodeSummaryJson>>(raw);
  if (!parsed || parsed.schema_version !== 1 || !parsed.sections || !parsed.coverage) {
    return null;
  }
  const sections = parsed.sections;
  const coverage = parsed.coverage;
  if (
    typeof sections.constraints !== 'string' ||
    typeof sections.decisions !== 'string' ||
    typeof sections.facts !== 'string' ||
    typeof sections.timeline !== 'string' ||
    typeof coverage.to_message_id !== 'string' ||
    typeof coverage.to_rowid !== 'number'
  ) {
    return null;
  }
  return {
    schema_version: 1,
    structured: parsed.structured === true,
    ...(typeof parsed.legacy_summary_id === 'string'
      ? { legacy_summary_id: parsed.legacy_summary_id }
      : {}),
    sections: {
      constraints: sections.constraints,
      decisions: sections.decisions,
      facts: sections.facts,
      timeline: sections.timeline,
    },
    coverage: {
      from_message_id:
        typeof coverage.from_message_id === 'string' ? coverage.from_message_id : null,
      to_message_id: coverage.to_message_id,
      from_rowid: typeof coverage.from_rowid === 'number' ? coverage.from_rowid : null,
      to_rowid: coverage.to_rowid,
      from_created_at:
        typeof coverage.from_created_at === 'string' ? coverage.from_created_at : null,
      to_created_at: typeof coverage.to_created_at === 'string' ? coverage.to_created_at : null,
    },
  };
}

function episodeRow(row: Record<string, unknown>): ThreadEpisodeRow {
  return {
    id: String(row['id']),
    thread_id: String(row['thread_id']),
    seq: Number(row['seq']),
    from_message_id: typeof row['from_message_id'] === 'string' ? row['from_message_id'] : null,
    to_message_id: String(row['to_message_id']),
    from_rowid: typeof row['from_rowid'] === 'number' ? row['from_rowid'] : null,
    to_rowid: Number(row['to_rowid']),
    summary_md: String(row['summary_md']),
    summary_json: String(row['summary_json']),
    entities_json: String(row['entities_json']),
    source: row['source'] as EpisodeSource,
    episode_hash: String(row['episode_hash']),
    created_at: String(row['created_at']),
  };
}

export function getLatestEpisode(db: DatabaseSync, threadId: string): ThreadEpisodeRow | null {
  const row = db
    .prepare('SELECT * FROM thread_episodes WHERE thread_id = ? ORDER BY seq DESC LIMIT 1')
    .get(threadId) as Record<string, unknown> | undefined;
  return row ? episodeRow(row) : null;
}

export function getNextEpisodeSeq(db: DatabaseSync, threadId: string): number {
  const row = db
    .prepare('SELECT COALESCE(MAX(seq), -1) AS max_seq FROM thread_episodes WHERE thread_id = ?')
    .get(threadId) as { max_seq: number };
  return Number(row.max_seq) + 1;
}

export function listThreadEpisodes(
  db: DatabaseSync,
  threadId: string,
  limit = MAX_CONTEXT_EPISODES,
): readonly ThreadEpisodeRow[] {
  const rows = db
    .prepare(
      `SELECT * FROM thread_episodes
       WHERE thread_id = ?
       ORDER BY seq DESC
       LIMIT ?`,
    )
    .all(threadId, Math.max(1, limit)) as Array<Record<string, unknown>>;
  return rows.map(episodeRow);
}

export interface QueryThreadEpisodesInput {
  readonly db: DatabaseSync;
  readonly threadId: string;
  readonly query?: string | undefined;
  readonly beforeSeq?: number | undefined;
  readonly limit?: number | undefined;
  readonly scope?: 'thread' | 'all' | undefined;
}

export interface QueryThreadEpisodesResult {
  readonly episodes: readonly ThreadEpisodeRow[];
  readonly hasMore: boolean;
  readonly nextBeforeSeq: number | null;
}

function escapeEpisodeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * Read-only bounded query over `thread_episodes` for main-agent `recall_episodes` (ADR-0120).
 * Always joins `threads` and strictly excludes hidden `kind = 'workspace'` threads in both
 * `scope: 'thread'` and `scope: 'all'` modes.
 *
 * `beforeSeq` / `nextBeforeSeq` are per-thread sequence cursors and apply strictly when
 * `scope !== 'all'`. In `scope: 'all'`, `beforeSeq` is ignored and `nextBeforeSeq` is always
 * `null` (while `hasMore` still accurately reflects whether more cross-thread rows exist).
 */
export function queryThreadEpisodes(input: QueryThreadEpisodesInput): QueryThreadEpisodesResult {
  const scopeAll = input.scope === 'all';
  const limit = Math.max(1, Math.min(6, Math.floor(input.limit ?? 4)));
  const clauses: string[] = ["t.kind <> 'workspace'"];
  const params: Array<string | number> = [];

  if (!scopeAll) {
    clauses.push('e.thread_id = ?');
    params.push(input.threadId);
  }

  if (
    !scopeAll &&
    typeof input.beforeSeq === 'number' &&
    Number.isInteger(input.beforeSeq) &&
    input.beforeSeq > 0
  ) {
    clauses.push('e.seq < ?');
    params.push(input.beforeSeq);
  }

  const trimmedQuery = input.query?.trim();
  if (trimmedQuery) {
    const terms = trimmedQuery.split(/\s+/).filter(Boolean).slice(0, 6);
    for (const term of terms) {
      const like = `%${escapeEpisodeLike(term)}%`;
      clauses.push("(e.summary_md LIKE ? ESCAPE '\\' OR e.entities_json LIKE ? ESCAPE '\\')");
      params.push(like, like);
    }
  }

  const orderBy = scopeAll ? 'e.created_at DESC, e.seq DESC, e.id ASC' : 'e.seq DESC, e.id ASC';
  const rows = input.db
    .prepare(
      `SELECT e.id, e.thread_id, e.seq, e.from_message_id, e.to_message_id,
              e.from_rowid, e.to_rowid, e.summary_md, e.summary_json,
              e.entities_json, e.source, e.episode_hash, e.created_at
       FROM thread_episodes e
       JOIN threads t ON t.id = e.thread_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY ${orderBy}
       LIMIT ?`,
    )
    .all(...params, limit + 1) as Array<Record<string, unknown>>;

  const hasMore = rows.length > limit;
  const episodes = rows.slice(0, limit).map(episodeRow);
  const lastEpisode = episodes[episodes.length - 1];
  const nextBeforeSeq =
    !scopeAll && hasMore && lastEpisode && lastEpisode.seq > 0 ? lastEpisode.seq : null;

  return { episodes, hasMore, nextBeforeSeq };
}

export function insertEpisode(
  db: DatabaseSync,
  input: EpisodeWriteInput,
  options: { readonly preserveHash?: boolean | undefined } = {},
): ThreadEpisodeRow {
  const computedHash = computeEpisodeHash(input);
  if (options.preserveHash && input.episode_hash) {
    // Restore preserves an existing immutable hash; validate that it matches the row content.
    if (input.episode_hash !== computedHash) {
      throw new Error('thread_episodes restore hash mismatch');
    }
  }
  const row: ThreadEpisodeRow = {
    id: input.id,
    thread_id: input.thread_id,
    seq: input.seq,
    from_message_id: input.from_message_id,
    to_message_id: input.to_message_id,
    from_rowid: input.from_rowid,
    to_rowid: input.to_rowid,
    summary_md: input.summary_md,
    summary_json: input.summary_json,
    entities_json: input.entities_json,
    source: input.source,
    episode_hash: input.episode_hash ?? computedHash,
    created_at: input.created_at,
  };
  db.prepare(
    `INSERT INTO thread_episodes (
       id, thread_id, seq, from_message_id, to_message_id, from_rowid, to_rowid,
       summary_md, summary_json, entities_json, source, episode_hash, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.thread_id,
    row.seq,
    row.from_message_id,
    row.to_message_id,
    row.from_rowid,
    row.to_rowid,
    row.summary_md,
    row.summary_json,
    row.entities_json,
    row.source,
    row.episode_hash,
    row.created_at,
  );
  return row;
}

export function resolveEpisodeCutoff(
  db: DatabaseSync,
  threadId: string,
  episode: ThreadEpisodeRow,
): EpisodeBoundary {
  const coverage = parseEpisodeSummaryJson(episode.summary_json)?.coverage;
  if (episode.to_rowid > 0) {
    const resolved = db
      .prepare('SELECT rowid FROM messages WHERE id = ? AND thread_id = ?')
      .get(episode.to_message_id, threadId) as { rowid: number } | undefined;
    if (resolved) {
      return { kind: 'rowid', rowid: Number(resolved.rowid) };
    }
    if (coverage?.to_created_at) {
      return { kind: 'created_at', createdAt: coverage.to_created_at };
    }
    return { kind: 'rowid', rowid: episode.to_rowid };
  }
  // `to_rowid === 0` happens when the legacy `up_to_message_id` message was deleted.
  // Prefer the migration-recorded coverage timestamp when available. When it is missing,
  // do NOT fall back to the legacy summary's own created_at: old compaction kept recent
  // raw rows that predate the summary's creation timestamp, so filtering by that time
  // would silently drop uncompressed messages. Re-reading from origin is lossless.
  if (coverage?.to_created_at) {
    return { kind: 'created_at', createdAt: coverage.to_created_at };
  }
  return { kind: 'start' };
}

export function loadRawMessagesAfterBoundary(
  db: DatabaseSync,
  threadId: string,
  boundary: EpisodeBoundary,
  limit?: number | undefined,
): readonly RawMessageRow[] {
  const base =
    "SELECT rowid, id, role, content_json, created_at FROM messages WHERE thread_id = ? AND (role IN ('user', 'ailora') OR (role = 'card' AND COALESCE(json_extract(content_json, '$.kind'), '') <> 'browser_session' AND LOWER(COALESCE(json_extract(content_json, '$.status'), '')) IN ('approved','rejected','denied','submitted','completed','answered','dismissed','expired','cancelled','changes_requested','saved','configured','resolved')))";
  let rows: RawMessageRow[];
  if (boundary.kind === 'rowid') {
    const cutoff = boundary.rowid ?? 0;
    if (limit === undefined) {
      rows = db
        .prepare(`${base} AND rowid > ? ORDER BY rowid ASC`)
        .all(threadId, cutoff) as unknown as RawMessageRow[];
    } else {
      const desc = db
        .prepare(`${base} AND rowid > ? ORDER BY rowid DESC LIMIT ?`)
        .all(threadId, cutoff, Math.max(1, limit)) as unknown as RawMessageRow[];
      rows = desc.reverse();
    }
  } else if (boundary.kind === 'created_at') {
    const createdAt = boundary.createdAt ?? '';
    if (limit === undefined) {
      rows = db
        .prepare(`${base} AND created_at > ? ORDER BY rowid ASC`)
        .all(threadId, createdAt) as unknown as RawMessageRow[];
    } else {
      const desc = db
        .prepare(`${base} AND created_at > ? ORDER BY rowid DESC LIMIT ?`)
        .all(threadId, createdAt, Math.max(1, limit)) as unknown as RawMessageRow[];
      rows = desc.reverse();
    }
  } else if (limit === undefined) {
    rows = db.prepare(`${base} ORDER BY rowid ASC`).all(threadId) as unknown as RawMessageRow[];
  } else {
    const desc = db
      .prepare(`${base} ORDER BY rowid DESC LIMIT ?`)
      .all(threadId, Math.max(1, limit)) as unknown as RawMessageRow[];
    rows = desc.reverse();
  }
  return rows;
}

export function loadContextRawMessages(
  db: DatabaseSync,
  threadId: string,
  latestEpisode: ThreadEpisodeRow | null,
): readonly RawMessageRow[] {
  // ADR-0113: never slice with an arbitrary sliding LIMIT 60 window (which drops one oldest row
  // every turn and invalidates the entire provider KV cache). Token-budget episode compaction
  // bounds the active raw tail cleanly at deterministic episode boundaries instead.
  if (!latestEpisode) {
    return loadRawMessagesAfterBoundary(db, threadId, { kind: 'start' });
  }
  const boundary = resolveEpisodeCutoff(db, threadId, latestEpisode);
  return loadRawMessagesAfterBoundary(db, threadId, boundary);
}

export function extractEpisodeEntities(text: string): readonly string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(
    /\b(?:brd|lib|gol|rtn|clm|run|thr|msg|sum|eps)_[A-Za-z0-9_-]{2,}\b/g,
  )) {
    if (match[0]) found.add(match[0]);
  }
  for (const match of text.matchAll(
    /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g,
  )) {
    if (match[0]) found.add(match[0]);
  }
  for (const match of text.matchAll(
    /\d+(?:\.\d+)?(?:%|‰|ms|s|m|h|d|kg|km|GB|MB|KB|USD|CNY|EUR|元|分钟|小时|天|周|个月|年)/g,
  )) {
    if (match[0]) found.add(match[0]);
  }
  for (const match of text.matchAll(/[《「]([^》」\n]{1,80})[》」]/g)) {
    if (match[0]) found.add(match[0]);
  }
  return [...found].sort();
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function snippetHeadTail(text: string, maxChars = 360): string {
  const clean = singleLine(text);
  if (clean.length <= maxChars) return clean;
  const head = Math.max(80, Math.floor(maxChars * 0.55));
  const tail = Math.max(60, maxChars - head);
  return `${clean.slice(0, head)}…${clean.slice(clean.length - tail)}`;
}

function extractiveSections(entries: readonly EpisodeBlockMessage[]): EpisodeSections {
  if (entries.length === 0) {
    return { constraints: '', decisions: '', facts: '', timeline: '' };
  }
  const constraints: string[] = [];
  const decisions: string[] = [];
  const facts: string[] = [];
  const timeline: string[] = [];

  const constraintRe =
    /(?:必须|不要|不能|约束|记得|要求|记住|务必|never|must|should not|do not|remember|constraint|rule)/i;
  const decisionRe = /(?:决定|选定|改为|确认|采用|方案|decided|choose|chosen|use |plan)/i;
  for (const entry of entries) {
    const clean = singleLine(entry.text);
    if (!clean) continue;
    if (constraintRe.test(clean)) constraints.push(`- ${snippetHeadTail(clean, 260)}`);
    if (decisionRe.test(clean))
      decisions.push(`- [${entry.createdAt}] ${snippetHeadTail(clean, 260)}`);
  }

  // Facts/timeline deterministically cover the head, middle, and tail without dropping the tail.
  const idxSet = new Set<number>();
  for (let i = 0; i < Math.min(entries.length, 6); i += 1) idxSet.add(i);
  for (let i = Math.max(0, entries.length - 6); i < entries.length; i += 1) idxSet.add(i);
  const mid = Math.floor(entries.length / 2);
  for (let i = Math.max(0, mid - 1); i <= Math.min(entries.length - 1, mid + 1); i += 1) {
    idxSet.add(i);
  }
  for (const index of [...idxSet].sort((a, b) => a - b)) {
    const entry = entries[index];
    if (!entry) continue;
    const clean = singleLine(entry.text);
    if (!clean) continue;
    const label = entry.role === 'user' ? '用户' : 'Ailora';
    timeline.push(`- [${entry.createdAt}] ${label}：${snippetHeadTail(clean, 320)}`);
    if (/\d|[《「]|brd_|lib_|gol_|rtn_/.test(clean)) {
      facts.push(`- [${entry.createdAt}] ${snippetHeadTail(clean, 260)}`);
    }
  }
  return {
    constraints: constraints.slice(0, 8).join('\n'),
    decisions: decisions.slice(0, 8).join('\n'),
    facts: facts.slice(0, 10).join('\n'),
    timeline: timeline.join('\n'),
  };
}

function renderSectionsMarkdown(sections: EpisodeSections): string {
  const block = (title: string, value: string) =>
    `### ${title}\n${value.trim() ? value.trim() : '- 无'}`;
  return [
    block('约束', sections.constraints),
    block('决定与未决事项', sections.decisions),
    block('事实与实体', sections.facts),
    block('时间线', sections.timeline),
  ].join('\n\n');
}

function charWeight(codePoint: number): number {
  return codePoint > 0x7f ? 1.15 : 1 / 3.8;
}

function splitTextByTokenBudget(text: string, maxTokens: number): string[] {
  const budget = Math.max(64, maxTokens);
  if (estimateTextTokens(text) <= budget) return [text];
  const parts: string[] = [];
  let current = '';
  let weight = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.codePointAt(index);
    if (code === undefined) break;
    const ch = String.fromCodePoint(code);
    const w = charWeight(code);
    if (weight + w > budget && current.length > 0) {
      parts.push(current);
      current = '';
      weight = 0;
    }
    current += ch;
    weight += w;
    index += ch.length;
  }
  if (current) parts.push(current);
  return parts;
}

interface TranscriptChunkEntry {
  readonly role: 'user' | 'ailora';
  readonly createdAt: string;
  readonly text: string;
}

function chunkBlockEntries(entries: readonly EpisodeBlockMessage[]): TranscriptChunkEntry[][] {
  const chunks: TranscriptChunkEntry[][] = [];
  let current: TranscriptChunkEntry[] = [];
  let currentTokens = 0;

  const flush = () => {
    if (current.length > 0) {
      chunks.push(current);
      current = [];
      currentTokens = 0;
    }
  };

  for (const entry of entries) {
    if (!entry.text.trim()) continue;
    const pieces = splitTextByTokenBudget(entry.text, EPISODE_CHUNK_TOKEN_BUDGET - 64);
    for (const piece of pieces) {
      const tokens = estimateTextTokens(piece) + 12;
      if (current.length > 0 && currentTokens + tokens > EPISODE_CHUNK_TOKEN_BUDGET) {
        flush();
      }
      current.push({ role: entry.role, createdAt: entry.createdAt, text: piece });
      currentTokens += tokens;
    }
  }
  flush();
  return chunks;
}

function formatTranscriptTime(iso: string): string {
  if (iso.length >= 16 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso)) {
    return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
  }
  return iso;
}

function formatChunk(chunk: readonly TranscriptChunkEntry[]): string {
  return chunk
    .map(
      (entry) =>
        `[${formatTranscriptTime(entry.createdAt)}] ${entry.role === 'user' ? 'User' : 'Ailora'}: ${entry.text}`,
    )
    .join('\n');
}

function parseEpisodeModelJson(raw: string): EpisodeSections | null {
  const parseCandidate = (input: string): Record<string, unknown> | null => {
    let candidate = input.trim();
    if (!candidate) return null;
    const fence = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(candidate);
    if (fence?.[1]) candidate = fence[1].trim();
    if (!candidate.startsWith('{')) {
      const start = candidate.indexOf('{');
      const end = candidate.lastIndexOf('}');
      if (start >= 0 && end > start) candidate = candidate.slice(start, end + 1);
    }
    const parsed = safeJsonParse<Record<string, unknown>>(candidate);
    return parsed && typeof parsed === 'object' ? parsed : null;
  };
  // Parse the JSON envelope before projection; projection inside JSON string values could
  // strip closing quotes/braces. Then project each section value independently.
  const parsed = parseCandidate(raw) ?? parseCandidate(projectModelText(raw));
  if (!parsed) return null;
  const pick = (key: string): string | null => {
    const value = parsed[key];
    if (typeof value === 'string') return projectModelText(value).trim();
    if (Array.isArray(value)) {
      const lines = value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => projectModelText(item).trim())
        .filter(Boolean)
        .map((item) => (item.startsWith('- ') ? item : `- ${item}`));
      return lines.join('\n');
    }
    return null;
  };
  const constraints = pick('constraints');
  const decisions = pick('decisions');
  const facts = pick('facts');
  const timeline = pick('timeline');
  if (constraints === null || decisions === null || facts === null || timeline === null) {
    return null;
  }
  if (!constraints && !decisions && !facts && !timeline) return null;
  return { constraints, decisions, facts, timeline };
}

function mergeSections(list: readonly EpisodeSections[]): EpisodeSections {
  const merge = (pick: (section: EpisodeSections) => string): string =>
    list
      .map(pick)
      .map((value) => value.trim())
      .filter(Boolean)
      .join('\n');
  return {
    constraints: merge((s) => s.constraints),
    decisions: merge((s) => s.decisions),
    facts: merge((s) => s.facts),
    timeline: merge((s) => s.timeline),
  };
}

function appendMissingEntities(
  sections: EpisodeSections,
  missing: readonly string[],
): { readonly sections: EpisodeSections; readonly summaryMd: string } {
  if (missing.length === 0) {
    return { sections, summaryMd: renderSectionsMarkdown(sections) };
  }
  const extra = `- 留存实体：${missing.join('、')}`;
  const facts = sections.facts.trim() ? `${sections.facts.trim()}\n${extra}` : extra;
  const updated: EpisodeSections = { ...sections, facts };
  return { sections: updated, summaryMd: renderSectionsMarkdown(updated) };
}

export async function buildEpisodeFromBlock(input: {
  readonly gateway?: ModelGateway | undefined;
  readonly threadId: string;
  readonly seq: number;
  readonly block: readonly EpisodeBlockMessage[];
  readonly traceId: string;
  readonly nowIso?: string | undefined;
}): Promise<EpisodeBuildResult> {
  const nonEmpty = input.block.filter((entry) => entry.text.trim().length > 0);
  const chunks = chunkBlockEntries(nonEmpty);
  const chunkSections: EpisodeSections[] = [];
  let allModel = chunks.length > 0;
  const gatewayReady = Boolean(
    input.gateway &&
      (typeof input.gateway.isScenarioReady === 'function'
        ? input.gateway.isScenarioReady('steward')
        : input.gateway.isTierReady('fast_cheap')),
  );

  for (const chunk of chunks) {
    const fallbackEntries: EpisodeBlockMessage[] = chunk.map((entry, idx) => ({
      rowid: idx + 1,
      id: '',
      role: entry.role,
      text: entry.text,
      createdAt: entry.createdAt,
    }));
    if (gatewayReady && input.gateway) {
      try {
        const gen = await input.gateway.generateText({
          tier: 'fast_cheap',
          scenario: 'steward',
          plane: 'steward',
          layer: 'steward',
          cacheKey: 'ailora:attention:episode:v1',
          traceId: input.traceId,
          maxOutputTokens: 1200,
          system: [
            'You condense one complete covered block of a personal conversation into a durable continuity episode.',
            'Return ONLY one JSON object with string fields: constraints, decisions, facts, timeline.',
            'Preserve decisions, user preferences, constraints, unresolved questions, concrete dates, numbers, named documents/apps, and prefixed ids such as brd_/lib_/gol_/rtn_.',
            'Never invent facts. Keep bullets concise and include the covered time range (UTC) in timeline.',
          ].join(' '),
          prompt: `Covered block transcript (complete, chronological):\n\n${formatChunk(chunk)}`,
        });
        const parsed = parseEpisodeModelJson(gen.text);
        if (parsed) {
          chunkSections.push(parsed);
        } else {
          allModel = false;
          chunkSections.push(extractiveSections(fallbackEntries));
        }
      } catch {
        allModel = false;
        chunkSections.push(extractiveSections(fallbackEntries));
      }
    } else {
      allModel = false;
      chunkSections.push(extractiveSections(fallbackEntries));
    }
  }

  const merged = mergeSections(
    chunkSections.length > 0 ? chunkSections : [extractiveSections(nonEmpty)],
  );
  const fullText = input.block.map((entry) => entry.text).join('\n');
  const requiredEntities = extractEpisodeEntities(fullText);
  const summaryForCheck = renderSectionsMarkdown(merged);
  const missing = requiredEntities.filter((entity) => !summaryForCheck.includes(entity));
  const { sections, summaryMd } = appendMissingEntities(merged, missing);
  const first = input.block[0];
  const last = input.block[input.block.length - 1];
  const coverage: EpisodeCoverage = {
    from_message_id: first?.id || null,
    to_message_id: last?.id || '',
    from_rowid: first ? first.rowid : null,
    to_rowid: last ? last.rowid : 0,
    from_created_at: first?.createdAt ?? null,
    to_created_at: last?.createdAt ?? null,
  };
  const summaryJson: EpisodeSummaryJson = {
    schema_version: 1,
    structured: allModel,
    sections,
    coverage,
  };
  const entitiesJson: EpisodeEntitiesJson = {
    schema_version: 1,
    status: missing.length > 0 ? 'backfilled' : allModel ? 'verified' : 'extractive_only',
    entities: requiredEntities,
    ...(missing.length > 0 ? { missing_in_summary: missing } : {}),
  };
  const finalSummaryMd = projectModelText(summaryMd).trim();
  return {
    summary_md: finalSummaryMd,
    summary_json: JSON.stringify(summaryJson),
    entities_json: JSON.stringify(entitiesJson),
    source: allModel ? 'model' : 'extractive',
    token_count: estimateTextTokens(finalSummaryMd),
  };
}

export function buildLegacyEpisodeFromSummary(input: {
  readonly summaryId: string;
  readonly threadId: string;
  readonly upToMessageId: string;
  readonly toRowid: number;
  readonly summaryMd: string;
  readonly createdAt: string;
  readonly fromCreatedAt: string | null;
  readonly toCreatedAt: string | null;
}): EpisodeWriteInput {
  const id = `eps_legacy_${input.summaryId}`;
  const summaryJson = JSON.stringify({
    schema_version: 1,
    structured: false,
    legacy_summary_id: input.summaryId,
    sections: { constraints: '', decisions: '', facts: '', timeline: '' },
    coverage: {
      from_message_id: null,
      to_message_id: input.upToMessageId,
      from_rowid: null,
      to_rowid: input.toRowid,
      from_created_at: input.fromCreatedAt,
      to_created_at: input.toCreatedAt,
    },
  });
  const entitiesJson = JSON.stringify({
    schema_version: 1,
    status: 'legacy_unverified',
    entities: [],
  });
  return {
    id,
    thread_id: input.threadId,
    seq: 0,
    from_message_id: null,
    to_message_id: input.upToMessageId,
    from_rowid: null,
    to_rowid: input.toRowid,
    summary_md: input.summaryMd,
    summary_json: summaryJson,
    entities_json: entitiesJson,
    source: 'legacy_import',
    created_at: input.createdAt,
  };
}

/**
 * Normalizes a claim or Markdown bullet line for prompt/doc deduplication across
 * date prefixes and second-person USER.md formatting (`用户` -> `你`).
 */
export function normalizeMemoryLineForDedupe(raw: string): string {
  return raw
    .replace(/^\s*[-*]\s+/, '')
    .replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, '')
    .replace(/^(?:用户|你)/, '')
    .replace(/[\s，。！？、；：,.!?;:'"“”‘’]+/g, '')
    .trim()
    .toLowerCase();
}

export interface BaselineMemoryDocs {
  readonly memoryMd?: string | undefined;
  readonly userMd?: string | undefined;
}

export interface LoadPinnedFactsOptions {
  /**
   * Exclude pinned `claim` rows already covered by the thread's frozen baseline
   * `MEMORY.md` / `USER.md` (ADR-0116 C7). Pass `false` to inspect raw hydrated pins,
   * or pass explicit `{ memoryMd, userMd }` to match an in-memory baseline.
   * Defaults to `true` (reads `turn_prompt_snapshot_v3:<threadId>`, falling back to `identity_docs`).
   */
  readonly excludeCoveredByBaseline?: boolean | BaselineMemoryDocs | undefined;
}

function loadBaselineMemoryDocsForThread(db: DatabaseSync, threadId: string): BaselineMemoryDocs {
  try {
    const snapRow = db
      .prepare('SELECT value FROM system_meta WHERE key = ?')
      .get(`turn_prompt_snapshot_v3:${threadId}`) as { value: string } | undefined;
    if (snapRow) {
      const parsed = safeJsonParse<{
        version?: number;
        baseline?: { memory_md?: unknown; user_md?: unknown };
      }>(snapRow.value);
      if (parsed?.version === 3 && parsed.baseline) {
        return {
          memoryMd: typeof parsed.baseline.memory_md === 'string' ? parsed.baseline.memory_md : '',
          userMd: typeof parsed.baseline.user_md === 'string' ? parsed.baseline.user_md : '',
        };
      }
    }
  } catch {
    // Fall back to identity_docs below.
  }
  try {
    const docs = db
      .prepare(
        "SELECT doc_key, content_md FROM identity_docs WHERE doc_key IN ('MEMORY.md', 'USER.md')",
      )
      .all() as Array<{ doc_key: string; content_md: string }>;
    return {
      memoryMd: docs.find((d) => d.doc_key === 'MEMORY.md')?.content_md ?? '',
      userMd: docs.find((d) => d.doc_key === 'USER.md')?.content_md ?? '',
    };
  } catch {
    return { memoryMd: '', userMd: '' };
  }
}

function collectCoveredMemoryNorms(docs: BaselineMemoryDocs): Set<string> {
  const covered = new Set<string>();
  for (const content of [docs.memoryMd, docs.userMd]) {
    if (!content) continue;
    for (const line of content.split(/\r?\n/)) {
      const norm = normalizeMemoryLineForDedupe(line);
      if (norm.length >= 3) covered.add(norm);
    }
  }
  return covered;
}

export function loadPinnedFacts(
  db: DatabaseSync,
  threadId: string,
  nowIso = new Date().toISOString(),
  options: LoadPinnedFactsOptions = {},
): readonly HydratedPinnedFact[] {
  const excludeOpt = options.excludeCoveredByBaseline ?? true;
  const coveredNorms =
    excludeOpt === false
      ? null
      : collectCoveredMemoryNorms(
          typeof excludeOpt === 'object'
            ? excludeOpt
            : loadBaselineMemoryDocsForThread(db, threadId),
        );
  const rows = db
    .prepare(
      `SELECT entity_kind, entity_id
       FROM thread_pinned_facts
       WHERE thread_id = ?
       ORDER BY created_at ASC, entity_kind ASC, entity_id ASC`,
    )
    .all(threadId) as Array<{ entity_kind: 'claim' | 'routine'; entity_id: string }>;
  const claims = db.prepare(
    `SELECT id, topic, text, source_quote, status, tier, valid_at, invalid_at
     FROM claims WHERE id = ?`,
  );
  const routines = db.prepare(
    `SELECT r.id, r.title, r.source_text, r.config_json, r.enabled, r.paused_by, r.goal_id,
            g.status AS goal_status
     FROM routines r
     LEFT JOIN goals g ON g.id = r.goal_id
     WHERE r.id = ?`,
  );
  const facts: HydratedPinnedFact[] = [];
  for (const row of rows) {
    if (row.entity_kind === 'claim') {
      const claim = claims.get(row.entity_id) as
        | {
            id: string;
            topic: string;
            text: string;
            source_quote: string;
            status: string;
            tier: string;
            valid_at: string | null;
            invalid_at: string | null;
          }
        | undefined;
      if (!claim) continue;
      if (claim.status !== 'active' || claim.tier !== 'core') continue;
      if (claim.valid_at && claim.valid_at > nowIso) continue;
      if (claim.invalid_at && claim.invalid_at <= nowIso) continue;
      if (coveredNorms) {
        const norm = normalizeMemoryLineForDedupe(claim.text);
        if (norm.length >= 3 && coveredNorms.has(norm)) continue;
      }
      facts.push({
        kind: 'claim',
        entityId: claim.id,
        label: `claim:${claim.topic}`,
        text: claim.text,
        sourceQuote: claim.source_quote,
      });
    } else {
      const routine = routines.get(row.entity_id) as
        | {
            id: string;
            title: string;
            source_text: string | null;
            config_json: string;
            enabled: number;
            paused_by: string | null;
            goal_id: string | null;
            goal_status: string | null;
          }
        | undefined;
      if (!routine) continue;
      if (routine.enabled !== 1 || routine.paused_by !== null) continue;
      if (routine.goal_id && routine.goal_status !== 'active') continue;
      const config = safeJsonParse<{ intent?: unknown }>(routine.config_json);
      const intent = typeof config?.intent === 'string' ? config.intent : '';
      const primary = routine.source_text?.trim() || intent.trim() || routine.title.trim();
      facts.push({
        kind: 'routine',
        entityId: routine.id,
        label: 'routine',
        text: primary,
        sourceQuote: routine.source_text,
      });
    }
  }
  return facts;
}

export function renderPinnedFactsForPrompt(facts: readonly HydratedPinnedFact[]): string {
  if (facts.length === 0) return '';
  const lines = facts.map((fact) => {
    const text = singleLine(fact.text);
    const capped =
      text.length > MAX_PINNED_FACT_DISPLAY_CHARS
        ? `${text.slice(0, MAX_PINNED_FACT_DISPLAY_CHARS)}…`
        : text;
    if (fact.kind === 'routine') {
      return `- [routine] ${capped}`;
    }
    return `- [${fact.label}] ${capped}`;
  });
  return [
    '<pinned_facts note="Authoritative live references joined from claims/routines; never cached copies.">',
    ...lines,
    '</pinned_facts>',
  ].join('\n');
}

export function pinThreadFact(
  db: DatabaseSync,
  threadId: string,
  entityKind: 'claim' | 'routine',
  entityId: string,
  createdAt = new Date().toISOString(),
): boolean {
  const clean = entityId.trim();
  if (!clean) return false;
  const result = db
    .prepare(
      `INSERT INTO thread_pinned_facts (thread_id, entity_kind, entity_id, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(thread_id, entity_kind, entity_id) DO NOTHING`,
    )
    .run(threadId, entityKind, clean, createdAt);
  return Number(result.changes) > 0;
}

export function unpinThreadFact(
  db: DatabaseSync,
  threadId: string,
  entityKind: 'claim' | 'routine',
  entityId: string,
): boolean {
  const result = db
    .prepare(
      `DELETE FROM thread_pinned_facts
       WHERE thread_id = ? AND entity_kind = ? AND entity_id = ?`,
    )
    .run(threadId, entityKind, entityId);
  return Number(result.changes) > 0;
}

export function syncPinnedFactsForThread(
  db: DatabaseSync,
  threadId: string,
  nowIso = new Date().toISOString(),
): number {
  let inserted = 0;
  // ADR-0116 C7: pin ONLY thread-local claims (originating from messages in this thread)
  // that are not already covered by the thread's frozen MEMORY.md / USER.md baseline, plus
  // active thread-local routines. Never re-inject all 40 global core claims into semiStaticAnchor.
  const coveredNorms = collectCoveredMemoryNorms(loadBaselineMemoryDocsForThread(db, threadId));
  const threadLocalClaims = db
    .prepare(
      `SELECT c.id, c.text
       FROM claims c
       JOIN messages m ON m.id = c.source_message_id
       WHERE m.thread_id = ?
         AND c.status = 'active'
         AND c.tier = 'core'
         AND (c.valid_at IS NULL OR c.valid_at <= ?)
         AND (c.invalid_at IS NULL OR c.invalid_at > ?)
       ORDER BY c.salience DESC, c.updated_at DESC, c.rowid DESC
       LIMIT 40`,
    )
    .all(threadId, nowIso, nowIso) as Array<{ id: string; text: string }>;
  const eligibleClaimIds = new Set<string>();
  for (const claim of threadLocalClaims) {
    const norm = normalizeMemoryLineForDedupe(claim.text);
    if (norm.length >= 3 && coveredNorms.has(norm)) continue;
    eligibleClaimIds.add(claim.id);
    if (pinThreadFact(db, threadId, 'claim', claim.id, nowIso)) inserted += 1;
  }
  const existingClaimPins = db
    .prepare(
      "SELECT entity_id FROM thread_pinned_facts WHERE thread_id = ? AND entity_kind = 'claim'",
    )
    .all(threadId) as Array<{ entity_id: string }>;
  for (const row of existingClaimPins) {
    if (!eligibleClaimIds.has(row.entity_id)) {
      unpinThreadFact(db, threadId, 'claim', row.entity_id);
    }
  }
  const routines = db
    .prepare(
      `SELECT r.id
       FROM routines r
       LEFT JOIN goals g ON g.id = r.goal_id
       WHERE r.thread_id = ?
         AND r.enabled = 1
         AND r.paused_by IS NULL
         AND (r.goal_id IS NULL OR g.status = 'active')`,
    )
    .all(threadId) as Array<{ id: string }>;
  const activeRoutineIds = new Set(routines.map((routine) => routine.id));
  for (const routine of routines) {
    if (pinThreadFact(db, threadId, 'routine', routine.id, nowIso)) inserted += 1;
  }
  const existingRoutinePins = db
    .prepare(
      "SELECT entity_id FROM thread_pinned_facts WHERE thread_id = ? AND entity_kind = 'routine'",
    )
    .all(threadId) as Array<{ entity_id: string }>;
  for (const row of existingRoutinePins) {
    if (!activeRoutineIds.has(row.entity_id)) {
      unpinThreadFact(db, threadId, 'routine', row.entity_id);
    }
  }
  return inserted;
}

export function pruneInvalidPinnedFacts(
  db: DatabaseSync,
  threadId?: string,
  nowIso = new Date().toISOString(),
): number {
  const scope = threadId ? 'AND p.thread_id = ?' : '';
  const params = threadId ? [nowIso, nowIso, threadId] : [nowIso, nowIso];
  const result = db
    .prepare(
      `DELETE FROM thread_pinned_facts AS p
       WHERE (
         p.entity_kind = 'claim' AND NOT EXISTS (
           SELECT 1 FROM claims c
           WHERE c.id = p.entity_id AND c.status = 'active' AND c.tier = 'core'
             AND (c.valid_at IS NULL OR c.valid_at <= ?)
             AND (c.invalid_at IS NULL OR c.invalid_at > ?)
         )
       ) OR (
         p.entity_kind = 'routine' AND NOT EXISTS (
           SELECT 1 FROM routines r
           LEFT JOIN goals g ON g.id = r.goal_id
           WHERE r.id = p.entity_id AND r.enabled = 1 AND r.paused_by IS NULL
             AND (r.goal_id IS NULL OR g.status = 'active')
         )
       )
       ${scope}`,
    )
    .run(...params);
  return Number(result.changes);
}

export function newEpisodeId(): string {
  return `eps_${randomUUID()}`;
}

export function episodePreviewText(row: Pick<ThreadEpisodeRow, 'summary_md'>): string {
  return projectModelText(row.summary_md);
}
