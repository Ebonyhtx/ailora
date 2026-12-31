import { lstatSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { safeJsonParse } from '@ailora/protocol';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import {
  extractReadableDocumentText,
  isExtractableOfficeDocument,
  isPlainTextMime,
} from '../config/office-preview.js';
import { isReadmeVisibleWorkspacePath } from './goal-readme.js';
import { pathTraversesSymlink } from './library-revisions.js';
import { isInImmediateTx, withImmediateTxIfNeeded } from './tx.js';
import { goalBlobRelPath, readCasBlob } from './workspace-service.js';

/**
 * CJK-friendly search projections for messages, claims, Collection documents and Goal
 * workspace text files (ADR-0077 + ADR-0079).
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

/** Bounded read/index size for Collection documents and Goal workspace text files. */
export const SEARCH_DOCUMENT_MAX_BYTES = 512 * 1024;

const TEXT_EXTENSION_RE =
  /\.(?:md|markdown|txt|text|json|jsonc|ts|tsx|mts|cts|js|jsx|mjs|cjs|css|scss|less|html?|xhtml|xml|svg|sql|yml|yaml|toml|ini|csv|tsv|log|py|rb|php|go|rs|java|kt|c|h|cpp|hpp|cs|sh|bash|zsh|ps1)$/i;
const BINARY_MIME_PREFIX_RE = /^(?:image|video|audio|font)\//i;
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
  const singleHanChars: string[] = [];
  let index = 0;
  while (index < chars.length) {
    const char = chars[index]!;
    if (isHanChar(char)) {
      let end = index + 1;
      while (end < chars.length && isHanChar(chars[end]!)) end += 1;
      const run = chars.slice(index, end);
      if (run.length === 1) {
        singleHanChars.push(run[0]!);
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

  // ADR-0079: a mixed single-Han + Latin/number token such as `都a` must match indexed
  // `京都a` (bigram `京都` + word `a`, unigram `都`). Phrase-only matching cannot see the
  // standalone Han character, so combine body terms with unigram clauses.
  if (singleHanChars.length > 0 && bodyTokens.length > 0) {
    const clauses = bodyTokens.map((term) => `({body_text} : "${term}")`);
    for (const han of singleHanChars) clauses.push(`({unigrams} : "${han}")`);
    return clauses.join(' AND ');
  }
  if (bodyTokens.length === 0) return null;
  return `{body_text} : "${bodyTokens.join(' ')}"`;
}

const ZH_WORD_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });
const AUTO_SEGMENT_MIN_HAN_CHARS = 7;
const NATURAL_SEGMENT_MIN_HAN_CHARS = 4;

function countHanChars(token: string): number {
  let count = 0;
  for (const char of token) {
    if (isHanChar(char)) count += 1;
  }
  return count;
}

function isSingleHanToken(token: string): boolean {
  const chars = Array.from(token);
  return chars.length === 1 && isHanChar(chars[0]!);
}

function segmentChineseSentenceToken(token: string): readonly string[] {
  const segments: string[] = [];
  for (const part of ZH_WORD_SEGMENTER.segment(token)) {
    if (!part.isWordLike) continue;
    const text = part.segment.trim();
    if (!text) continue;
    const chars = Array.from(text);
    const hasNonHanWord = chars.some((ch) => isWordChar(ch));
    if (hasNonHanWord) {
      if (chars.length >= 2) {
        segments.push(text);
      }
      continue;
    }
    if (chars.length >= 2) {
      segments.push(text);
    }
  }
  return segments;
}

export interface SearchFtsQueryOptions {
  readonly maxTokens?: number | undefined;
  /**
   * `'auto'` (default) preserves ADR-0077 exact contiguous bigram phrase matching for short
   * Chinese keywords (Han length <= 6, e.g. `京都三日`, `京都旅行手册`) while segmenting longer
   * spaceless Chinese sentences (`Intl.Segmenter('zh', { granularity: 'word' })`).
   * `'natural'` also segments shorter conversational Chinese sentences (Han length >= 4).
   */
  readonly mode?: 'auto' | 'natural' | undefined;
}

/**
 * Builds an FTS5 MATCH expression from a user query with whitespace-token OR semantics:
 * - Short Chinese keywords preserve ADR-0077 contiguous bigram phrase matching.
 * - Longer spaceless natural Chinese sentences are segmented via `Intl.Segmenter('zh')` into
 *   meaningful word-level bigram OR clauses so conversational queries recall archival memories.
 */
export function buildSearchFtsQuery(raw: string, options?: SearchFtsQueryOptions): string | null {
  const maxTokens = Math.max(
    1,
    Math.min(16, Math.floor(options?.maxTokens ?? DEFAULT_MAX_QUERY_TOKENS)),
  );
  const mode = options?.mode ?? 'auto';
  const segmentMinHan =
    mode === 'natural' ? NATURAL_SEGMENT_MIN_HAN_CHARS : AUTO_SEGMENT_MIN_HAN_CHARS;
  const rawTokens = raw
    .replace(/[^\p{L}\p{N}_]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const clauses: string[] = [];
  const seenClauses = new Set<string>();
  const deferredFallbackClauses: string[] = [];
  const pushClause = (clause: string | null, target = clauses): void => {
    if (!clause) return;
    const wrapped = `(${clause})`;
    if (seenClauses.has(wrapped)) return;
    seenClauses.add(wrapped);
    target.push(wrapped);
  };

  for (const token of rawTokens) {
    if (clauses.length >= maxTokens) break;
    const hanCount = countHanChars(token);
    if (hanCount >= segmentMinHan) {
      const segmented = segmentChineseSentenceToken(token);
      if (segmented.length > 0) {
        for (const piece of segmented) {
          if (clauses.length >= maxTokens) break;
          pushClause(buildQueryClause(piece));
        }
        continue;
      }
    }
    if (mode === 'natural' && rawTokens.length > 1 && isSingleHanToken(token)) {
      pushClause(buildQueryClause(token), deferredFallbackClauses);
      continue;
    }
    pushClause(buildQueryClause(token));
  }

  if (clauses.length === 0 && deferredFallbackClauses.length > 0) {
    for (const fallback of deferredFallbackClauses.slice(0, maxTokens)) {
      clauses.push(fallback);
    }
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

function hasDocumentSearchTables(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM sqlite_master
       WHERE type IN ('table', 'view')
         AND name IN ('library_search_fts', 'workspace_search_fts')`,
    )
    .get() as { cnt: number } | undefined;
  return (row?.cnt ?? 0) === 2;
}

function hasGoalReadmeTable(db: DatabaseSync): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'goal_workspace_readme'`,
    )
    .get() as { present: number } | undefined;
  return Boolean(row);
}

export function extractMessageSearchText(contentJson: string): string {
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

interface LibraryProjectionRow {
  readonly id: string;
  readonly title: string;
  readonly storage_path: string;
  readonly mime_type: string;
  readonly artifact_kind: string;
  readonly content_hash: string;
  readonly bytes: number;
  readonly deleted_at: string | null;
  readonly presentation_surface: string;
}

interface WorkspaceFileProjectionRow {
  readonly path: string;
  readonly blob_sha256: string;
  readonly bytes: number;
}

export type SearchIndexScope = 'messages' | 'claims' | 'library' | 'workspace';

export interface FlushSearchIndexOptions {
  /**
   * Restrict which pending projection queues are drained. Hot chat paths (e.g. `recallClaims`)
   * flush only `['messages', 'claims']` so large document indexing never stalls turns, while
   * full search (`/api/search`) drains all queues when `dataDir` is supplied.
   */
  readonly scopes?: readonly SearchIndexScope[] | undefined;
}

type SearchEntityKind = 'message' | 'claim' | 'library_item' | 'workspace_file';

interface PreparedMessageItem {
  readonly kind: 'message';
  readonly entityId: string;
  readonly snapshot: { readonly role: string; readonly contentJson: string } | null;
  readonly entry: {
    readonly id: string;
    readonly threadId: string;
    readonly bodyText: string;
    readonly unigrams: string;
  } | null;
}

interface PreparedClaimItem {
  readonly kind: 'claim';
  readonly entityId: string;
  readonly snapshot: {
    readonly topic: string;
    readonly text: string;
    readonly status: string;
  } | null;
  readonly entry: {
    readonly id: string;
    readonly bodyText: string;
    readonly unigrams: string;
  } | null;
}

interface PreparedLibraryItem {
  readonly kind: 'library_item';
  readonly entityId: string;
  readonly snapshot: {
    readonly title: string;
    readonly storagePath: string;
    readonly contentHash: string;
    readonly deletedAt: string | null;
    readonly presentationSurface: string;
  } | null;
  readonly entry: {
    readonly id: string;
    readonly title: string;
    readonly bodyText: string;
    readonly unigrams: string;
  } | null;
}

interface PreparedWorkspaceEntry {
  readonly goalId: string;
  readonly rev: number;
  readonly path: string;
  readonly title: string;
  readonly bodyText: string;
  readonly unigrams: string;
}

interface PreparedWorkspaceItem {
  readonly kind: 'workspace_file';
  readonly entityId: string;
  readonly snapshot: {
    readonly goalExists: boolean;
    readonly headRev: number;
    readonly readmePath: string | null;
    readonly readmeRev: number | null;
    readonly readmeContentMd: string | null;
  };
  readonly entries: readonly PreparedWorkspaceEntry[];
}

type PreparedPendingItem =
  PreparedMessageItem | PreparedClaimItem | PreparedLibraryItem | PreparedWorkspaceItem;

function isTextLikeLibraryDocument(row: {
  readonly title?: string;
  readonly mime_type: string;
  readonly storage_path: string;
}): boolean {
  const mime = row.mime_type.toLowerCase().split(';')[0]?.trim() ?? '';
  if (BINARY_MIME_PREFIX_RE.test(mime)) return false;
  if (mime === 'application/pdf') return false;
  if (isExtractableOfficeDocument(mime, row.title ?? row.storage_path)) {
    return true;
  }
  if (isPlainTextMime(mime)) {
    return true;
  }
  if (mime === 'application/octet-stream' || mime === '') {
    return TEXT_EXTENSION_RE.test(row.storage_path);
  }
  return TEXT_EXTENSION_RE.test(row.storage_path);
}

function isTextLikeWorkspaceDocument(path: string): boolean {
  if (TEXT_EXTENSION_RE.test(path)) return true;
  const base = path.split('/').at(-1) ?? '';
  // Extensionless text files (Makefile, LICENSE, README, notes) are sniffed after the
  // bounded read; binary files without an extension are rejected by isLikelyTextBuffer.
  return base.length > 0 && !base.startsWith('.') && !base.includes('.');
}

function isLikelyTextBuffer(bytes: Buffer): boolean {
  if (bytes.byteLength === 0) return true;
  const sampleLength = Math.min(bytes.byteLength, 4096);
  let control = 0;
  for (let index = 0; index < sampleLength; index += 1) {
    const byte = bytes[index]!;
    if (byte === 0) return false;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) control += 1;
  }
  if (control / sampleLength > 0.05) return false;
  const decoded = bytes.toString('utf8');
  const replacementCount = (decoded.match(/\uFFFD/g) ?? []).length;
  if (decoded.length > 0 && replacementCount / decoded.length > 0.05) return false;
  return true;
}

function readLibrarySearchText(
  dataDir: string,
  row: { readonly title: string; readonly mime_type: string; readonly storage_path: string },
): string | null {
  try {
    const safe = resolveSafeDataPath(dataDir, row.storage_path);
    if (pathTraversesSymlink(dataDir, safe.absPath)) return null;
    const st = lstatSync(safe.absPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    if (st.size > SEARCH_DOCUMENT_MAX_BYTES) return null;
    const bytes = readFileSync(safe.absPath);
    if (bytes.byteLength > SEARCH_DOCUMENT_MAX_BYTES) return null;
    if (isExtractableOfficeDocument(row.mime_type, row.title || row.storage_path)) {
      const extracted = extractReadableDocumentText({
        title: row.title || row.storage_path,
        mimeType: row.mime_type,
        bytes,
        maxChars: 120_000,
      });
      return extracted.text;
    }
    return isLikelyTextBuffer(bytes) ? bytes.toString('utf8') : null;
  } catch {
    return null;
  }
}

function resolveEntityKindsForFlush(
  documentTables: boolean,
  dataDir: string | undefined,
  options?: FlushSearchIndexOptions,
): readonly SearchEntityKind[] {
  const supportsDocuments = documentTables && Boolean(dataDir);
  if (!options?.scopes) {
    return supportsDocuments
      ? ['message', 'claim', 'library_item', 'workspace_file']
      : ['message', 'claim'];
  }
  const kinds: SearchEntityKind[] = [];
  const seen = new Set<SearchEntityKind>();
  const add = (kind: SearchEntityKind): void => {
    if (!seen.has(kind)) {
      seen.add(kind);
      kinds.push(kind);
    }
  };
  for (const scope of options.scopes) {
    if (scope === 'messages') add('message');
    else if (scope === 'claims') add('claim');
    else if (scope === 'library' && supportsDocuments) add('library_item');
    else if (scope === 'workspace' && supportsDocuments) add('workspace_file');
  }
  return kinds;
}

/**
 * Prepares FTS5 projection payloads for a pending batch — including all synchronous filesystem
 * reads, OOXML extraction, CAS SHA-256 verification, and CJK bigram tokenization — BEFORE
 * acquiring a SQLite `BEGIN IMMEDIATE` write lock.
 */
function prepareLibraryItem(
  db: DatabaseSync,
  dataDir: string,
  itemId: string,
): PreparedLibraryItem {
  const row = db
    .prepare(
      `SELECT id, title, storage_path, mime_type, artifact_kind, content_hash, bytes, deleted_at, presentation_surface
       FROM library_items WHERE id = ?`,
    )
    .get(itemId) as LibraryProjectionRow | undefined;
  if (!row) {
    return { kind: 'library_item', entityId: itemId, snapshot: null, entry: null };
  }
  const snapshot = {
    title: row.title,
    storagePath: row.storage_path,
    contentHash: row.content_hash,
    deletedAt: row.deleted_at,
    presentationSurface: row.presentation_surface,
  };
  if (
    row.deleted_at !== null ||
    row.presentation_surface === 'app_bundle' ||
    row.bytes > SEARCH_DOCUMENT_MAX_BYTES ||
    !isTextLikeLibraryDocument(row)
  ) {
    return { kind: 'library_item', entityId: itemId, snapshot, entry: null };
  }
  let body: string | null = null;
  try {
    body = readLibrarySearchText(dataDir, row);
  } catch {
    body = null;
  }
  if (!body) {
    return { kind: 'library_item', entityId: itemId, snapshot, entry: null };
  }
  const text = `${row.title}\n${body}`.trim();
  if (!text) {
    return { kind: 'library_item', entityId: itemId, snapshot, entry: null };
  }
  const columns = buildSearchIndexColumns(text);
  if (!columns.bodyText && !columns.unigrams) {
    return { kind: 'library_item', entityId: itemId, snapshot, entry: null };
  }
  return {
    kind: 'library_item',
    entityId: itemId,
    snapshot,
    entry: {
      id: row.id,
      title: row.title,
      bodyText: columns.bodyText,
      unigrams: columns.unigrams,
    },
  };
}

function prepareWorkspaceFiles(
  db: DatabaseSync,
  dataDir: string,
  goalId: string,
): PreparedWorkspaceItem {
  const goal = db.prepare('SELECT id FROM goals WHERE id = ?').get(goalId) as
    { id: string } | undefined;
  if (!goal) {
    return {
      kind: 'workspace_file',
      entityId: goalId,
      snapshot: {
        goalExists: false,
        headRev: 0,
        readmePath: null,
        readmeRev: null,
        readmeContentMd: null,
      },
      entries: [],
    };
  }
  const workspace = db
    .prepare('SELECT head_rev FROM goal_workspaces WHERE goal_id = ?')
    .get(goalId) as { head_rev: number } | undefined;
  const headRev = workspace?.head_rev ?? 0;
  const indexed = new Set<string>();
  const entries: PreparedWorkspaceEntry[] = [];
  if (headRev > 0) {
    const fileRows = db
      .prepare(
        `SELECT path, blob_sha256, bytes FROM goal_files
         WHERE goal_id = ? AND rev = ? ORDER BY path ASC`,
      )
      .all(goalId, headRev) as unknown as WorkspaceFileProjectionRow[];
    for (const file of fileRows) {
      if (indexed.has(file.path)) continue;
      if (!isReadmeVisibleWorkspacePath(file.path)) continue;
      if (file.bytes > SEARCH_DOCUMENT_MAX_BYTES) continue;
      if (!isTextLikeWorkspaceDocument(file.path)) continue;
      let bytes: Buffer;
      try {
        const relPath = goalBlobRelPath(goalId, file.blob_sha256);
        const abs = resolveSafeDataPath(dataDir, relPath);
        if (pathTraversesSymlink(dataDir, abs.absPath)) continue;
        const st = lstatSync(abs.absPath);
        if (
          st.isSymbolicLink() ||
          !st.isFile() ||
          st.size !== file.bytes ||
          st.size > SEARCH_DOCUMENT_MAX_BYTES
        ) {
          continue;
        }
        bytes = readCasBlob(dataDir, relPath, file.blob_sha256);
      } catch {
        continue;
      }
      if (bytes.byteLength !== file.bytes || !isLikelyTextBuffer(bytes)) continue;
      const body = bytes.toString('utf8');
      const text = `${file.path}\n${body}`.trim();
      if (!text) continue;
      const columns = buildSearchIndexColumns(text);
      if (!columns.bodyText && !columns.unigrams) continue;
      entries.push({
        goalId,
        rev: headRev,
        path: file.path,
        title: file.path,
        bodyText: columns.bodyText,
        unigrams: columns.unigrams,
      });
      indexed.add(file.path);
    }
  }
  let readmePath: string | null = null;
  let readmeRev: number | null = null;
  let readmeContentMd: string | null = null;
  if (hasGoalReadmeTable(db)) {
    const readme = db
      .prepare('SELECT path, rev, content_md FROM goal_workspace_readme WHERE goal_id = ?')
      .get(goalId) as { path: string; rev: number; content_md: string } | undefined;
    if (readme) {
      readmePath = readme.path;
      readmeRev = readme.rev;
      readmeContentMd = readme.content_md;
      if (!indexed.has(readme.path) && isReadmeVisibleWorkspacePath(readme.path)) {
        const text = `${readme.path}\n${readme.content_md}`.trim();
        if (text) {
          const columns = buildSearchIndexColumns(text);
          if (columns.bodyText || columns.unigrams) {
            entries.push({
              goalId,
              rev: readme.rev,
              path: readme.path,
              title: readme.path,
              bodyText: columns.bodyText,
              unigrams: columns.unigrams,
            });
          }
        }
      }
    }
  }
  return {
    kind: 'workspace_file',
    entityId: goalId,
    snapshot: {
      goalExists: true,
      headRev,
      readmePath,
      readmeRev,
      readmeContentMd,
    },
    entries,
  };
}

function preparePendingBatch(
  db: DatabaseSync,
  batch: readonly PendingRow[],
  dataDir: string | undefined,
  supportsDocuments: boolean,
): readonly PreparedPendingItem[] {
  const selectMessage = db.prepare(
    'SELECT id, thread_id, role, content_json FROM messages WHERE id = ?',
  );
  const selectClaim = db.prepare('SELECT id, topic, text, status FROM claims WHERE id = ?');
  const prepared: PreparedPendingItem[] = [];

  for (const item of batch) {
    if (item.entity_kind === 'message') {
      const row = selectMessage.get(item.entity_id) as unknown as MessageProjectionRow | undefined;
      if (!row) {
        prepared.push({
          kind: 'message',
          entityId: item.entity_id,
          snapshot: null,
          entry: null,
        });
        continue;
      }
      let entry: PreparedMessageItem['entry'] = null;
      if (row.role === 'user' || row.role === 'ailora') {
        const text = extractMessageSearchText(row.content_json);
        if (text) {
          const columns = buildSearchIndexColumns(text);
          if (columns.bodyText || columns.unigrams) {
            entry = {
              id: row.id,
              threadId: row.thread_id,
              bodyText: columns.bodyText,
              unigrams: columns.unigrams,
            };
          }
        }
      }
      prepared.push({
        kind: 'message',
        entityId: item.entity_id,
        snapshot: { role: row.role, contentJson: row.content_json },
        entry,
      });
    } else if (item.entity_kind === 'claim') {
      const row = selectClaim.get(item.entity_id) as unknown as ClaimProjectionRow | undefined;
      if (!row) {
        prepared.push({
          kind: 'claim',
          entityId: item.entity_id,
          snapshot: null,
          entry: null,
        });
        continue;
      }
      let entry: PreparedClaimItem['entry'] = null;
      if (row.status === 'active') {
        const text = `${row.topic} ${row.text.trim()}`.trim();
        if (text) {
          const columns = buildSearchIndexColumns(text);
          if (columns.bodyText || columns.unigrams) {
            entry = {
              id: row.id,
              bodyText: columns.bodyText,
              unigrams: columns.unigrams,
            };
          }
        }
      }
      prepared.push({
        kind: 'claim',
        entityId: item.entity_id,
        snapshot: { topic: row.topic, text: row.text, status: row.status },
        entry,
      });
    } else if (item.entity_kind === 'library_item' && supportsDocuments && dataDir) {
      try {
        prepared.push(prepareLibraryItem(db, dataDir, item.entity_id));
      } catch {
        prepared.push({
          kind: 'library_item',
          entityId: item.entity_id,
          snapshot: null,
          entry: null,
        });
      }
    } else if (item.entity_kind === 'workspace_file' && supportsDocuments && dataDir) {
      try {
        prepared.push(prepareWorkspaceFiles(db, dataDir, item.entity_id));
      } catch {
        prepared.push({
          kind: 'workspace_file',
          entityId: item.entity_id,
          snapshot: {
            goalExists: false,
            headRev: 0,
            readmePath: null,
            readmeRev: null,
            readmeContentMd: null,
          },
          entries: [],
        });
      }
    }
  }
  return prepared;
}

function commitPreparedBatchInTx(
  db: DatabaseSync,
  prepared: readonly PreparedPendingItem[],
  documentTables: boolean,
  verifyFreshness: boolean,
): { readonly committed: number; readonly staleCount: number } {
  const deletePending = db.prepare(
    'DELETE FROM search_index_pending WHERE entity_kind = ? AND entity_id = ?',
  );
  const deleteMessageFts = db.prepare('DELETE FROM messages_search_fts WHERE message_id = ?');
  const insertMessageFts = db.prepare(
    `INSERT INTO messages_search_fts (message_id, thread_id, body_text, unigrams)
     VALUES (?, ?, ?, ?)`,
  );
  const deleteClaimFts = db.prepare('DELETE FROM claims_search_fts WHERE claim_id = ?');
  const insertClaimFts = db.prepare(
    `INSERT INTO claims_search_fts (claim_id, body_text, unigrams)
     VALUES (?, ?, ?)`,
  );
  const deleteLibraryFts = documentTables
    ? db.prepare('DELETE FROM library_search_fts WHERE item_id = ?')
    : null;
  const insertLibraryFts = documentTables
    ? db.prepare(
        `INSERT INTO library_search_fts (item_id, title, body_text, unigrams)
         VALUES (?, ?, ?, ?)`,
      )
    : null;
  const deleteWorkspaceFts = documentTables
    ? db.prepare('DELETE FROM workspace_search_fts WHERE goal_id = ?')
    : null;
  const insertWorkspaceFts = documentTables
    ? db.prepare(
        `INSERT INTO workspace_search_fts (goal_id, rev, path, title, body_text, unigrams)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
    : null;

  const checkMessage = verifyFreshness
    ? db.prepare('SELECT role, content_json FROM messages WHERE id = ?')
    : null;
  const checkClaim = verifyFreshness
    ? db.prepare('SELECT topic, text, status FROM claims WHERE id = ?')
    : null;
  const checkLibrary =
    verifyFreshness && documentTables
      ? db.prepare(
          'SELECT title, storage_path, content_hash, deleted_at, presentation_surface FROM library_items WHERE id = ?',
        )
      : null;
  const checkGoal =
    verifyFreshness && documentTables ? db.prepare('SELECT id FROM goals WHERE id = ?') : null;
  const checkWorkspace =
    verifyFreshness && documentTables
      ? db.prepare('SELECT head_rev FROM goal_workspaces WHERE goal_id = ?')
      : null;
  const checkReadme =
    verifyFreshness && documentTables && hasGoalReadmeTable(db)
      ? db.prepare('SELECT path, rev, content_md FROM goal_workspace_readme WHERE goal_id = ?')
      : null;

  let committed = 0;
  let staleCount = 0;

  for (const item of prepared) {
    if (item.kind === 'message') {
      if (checkMessage) {
        const cur = checkMessage.get(item.entityId) as
          { role: string; content_json: string } | undefined;
        const unchanged =
          item.snapshot === null
            ? !cur
            : Boolean(
                cur &&
                cur.role === item.snapshot.role &&
                cur.content_json === item.snapshot.contentJson,
              );
        if (!unchanged) {
          staleCount += 1;
          continue;
        }
      }
      deleteMessageFts.run(item.entityId);
      if (item.entry) {
        insertMessageFts.run(
          item.entry.id,
          item.entry.threadId,
          item.entry.bodyText,
          item.entry.unigrams,
        );
      }
      deletePending.run('message', item.entityId);
      committed += 1;
    } else if (item.kind === 'claim') {
      if (checkClaim) {
        const cur = checkClaim.get(item.entityId) as
          { topic: string; text: string; status: string } | undefined;
        const unchanged =
          item.snapshot === null
            ? !cur
            : Boolean(
                cur &&
                cur.topic === item.snapshot.topic &&
                cur.text === item.snapshot.text &&
                cur.status === item.snapshot.status,
              );
        if (!unchanged) {
          staleCount += 1;
          continue;
        }
      }
      deleteClaimFts.run(item.entityId);
      if (item.entry) {
        insertClaimFts.run(item.entry.id, item.entry.bodyText, item.entry.unigrams);
      }
      deletePending.run('claim', item.entityId);
      committed += 1;
    } else if (item.kind === 'library_item' && deleteLibraryFts && insertLibraryFts) {
      if (checkLibrary) {
        const cur = checkLibrary.get(item.entityId) as
          | {
              title: string;
              storage_path: string;
              content_hash: string;
              deleted_at: string | null;
              presentation_surface: string;
            }
          | undefined;
        if (!cur || cur.deleted_at !== null) {
          // Item vanished or was soft-deleted between pre-read and commit: remove FTS entry cleanly.
          deleteLibraryFts.run(item.entityId);
          deletePending.run('library_item', item.entityId);
          committed += 1;
          continue;
        }
        const unchanged = Boolean(
          item.snapshot &&
          cur.title === item.snapshot.title &&
          cur.storage_path === item.snapshot.storagePath &&
          cur.content_hash === item.snapshot.contentHash &&
          cur.deleted_at === item.snapshot.deletedAt &&
          cur.presentation_surface === item.snapshot.presentationSurface,
        );
        if (!unchanged) {
          staleCount += 1;
          continue;
        }
      }
      deleteLibraryFts.run(item.entityId);
      if (item.entry) {
        insertLibraryFts.run(
          item.entry.id,
          item.entry.title,
          item.entry.bodyText,
          item.entry.unigrams,
        );
      }
      deletePending.run('library_item', item.entityId);
      committed += 1;
    } else if (item.kind === 'workspace_file' && deleteWorkspaceFts && insertWorkspaceFts) {
      if (checkGoal && checkWorkspace) {
        const curGoal = checkGoal.get(item.entityId) as { id: string } | undefined;
        if (!curGoal) {
          deleteWorkspaceFts.run(item.entityId);
          deletePending.run('workspace_file', item.entityId);
          committed += 1;
          continue;
        }
        const curWs = checkWorkspace.get(item.entityId) as { head_rev: number } | undefined;
        const curHeadRev = curWs?.head_rev ?? 0;
        const curReadme = checkReadme
          ? (checkReadme.get(item.entityId) as
              { path: string; rev: number; content_md: string } | undefined)
          : undefined;
        const unchanged =
          item.snapshot.goalExists &&
          curHeadRev === item.snapshot.headRev &&
          (curReadme?.path ?? null) === item.snapshot.readmePath &&
          (curReadme?.rev ?? null) === item.snapshot.readmeRev &&
          (curReadme?.content_md ?? null) === item.snapshot.readmeContentMd;
        if (!unchanged) {
          staleCount += 1;
          continue;
        }
      }
      deleteWorkspaceFts.run(item.entityId);
      for (const entry of item.entries) {
        insertWorkspaceFts.run(
          entry.goalId,
          entry.rev,
          entry.path,
          entry.title,
          entry.bodyText,
          entry.unigrams,
        );
      }
      deletePending.run('workspace_file', item.entityId);
      committed += 1;
    }
  }

  return { committed, staleCount };
}

function drainPendingQueues(
  db: DatabaseSync,
  dataDir: string | undefined,
  entityKinds: readonly SearchEntityKind[],
  documentTables: boolean,
): number {
  if (entityKinds.length === 0) return 0;
  const supportsDocuments = documentTables && Boolean(dataDir);
  const placeholders = entityKinds.map(() => '?').join(', ');
  const pendingStmt = db.prepare(
    `SELECT entity_kind, entity_id FROM search_index_pending
     WHERE entity_kind IN (${placeholders})
     ORDER BY entity_kind ASC, entity_id ASC LIMIT ?`,
  );

  let processed = 0;
  const maxStalePasses = 3;
  let consecutiveZeroCommitPasses = 0;

  for (;;) {
    const batch = pendingStmt.all(...entityKinds, PENDING_BATCH_SIZE) as unknown as PendingRow[];
    if (batch.length === 0) break;

    if (isInImmediateTx(db)) {
      // Caller already holds BEGIN IMMEDIATE (e.g. atomic backup restore).
      const prepared = preparePendingBatch(db, batch, dataDir, supportsDocuments);
      const { committed } = commitPreparedBatchInTx(db, prepared, documentTables, false);
      processed += committed;
      if (batch.length < PENDING_BATCH_SIZE) break;
      continue;
    }

    // Outside any transaction: perform ALL disk reads & CJK bigram tokenization BEFORE
    // opening BEGIN IMMEDIATE so SQLite write locks only wrap fast prepared SQL writes.
    const prepared = preparePendingBatch(db, batch, dataDir, supportsDocuments);
    const { committed, staleCount } = withImmediateTxIfNeeded(db, () =>
      commitPreparedBatchInTx(db, prepared, documentTables, true),
    );
    processed += committed;

    if (committed === 0 && staleCount > 0) {
      consecutiveZeroCommitPasses += 1;
      if (consecutiveZeroCommitPasses >= maxStalePasses) break;
    } else {
      consecutiveZeroCommitPasses = 0;
    }
    if (batch.length < PENDING_BATCH_SIZE && staleCount === 0) break;
  }

  return processed;
}

/**
 * Applies trigger-queued index changes. Safe to call before reads; when called outside a
 * transaction, pre-reads files and computes CJK bigram projections BEFORE opening `BEGIN
 * IMMEDIATE` so SQLite write locks stay brief. No-op before migration 0043.
 * Document projections require a `dataDir`; without one (or when `options.scopes` excludes
 * `'library'`/`'workspace'`), document pending rows remain queued without blocking chat paths.
 */
export function flushSearchIndex(
  db: DatabaseSync,
  dataDir?: string | undefined,
  options?: FlushSearchIndexOptions,
): number {
  if (!hasSearchIndexTables(db)) return 0;
  const documentTables = hasDocumentSearchTables(db);
  const entityKinds = resolveEntityKindsForFlush(documentTables, dataDir, options);
  if (entityKinds.length === 0) return 0;
  const placeholders = entityKinds.map(() => '?').join(', ');
  const hasPending = db
    .prepare(
      `SELECT 1 AS present FROM search_index_pending
       WHERE entity_kind IN (${placeholders})
       LIMIT 1`,
    )
    .get(...entityKinds) as { present: number } | undefined;
  if (!hasPending) return 0;
  return drainPendingQueues(db, dataDir, entityKinds, documentTables);
}

/** Clears and rebuilds all projection tables from authoritative rows. */
export function rebuildSearchIndex(db: DatabaseSync, dataDir?: string | undefined): number {
  if (!hasSearchIndexTables(db)) return 0;
  const documentTables = hasDocumentSearchTables(db);
  const entityKinds = resolveEntityKindsForFlush(documentTables, dataDir);
  withImmediateTxIfNeeded(db, () => {
    db.exec(`
      DELETE FROM messages_search_fts;
      DELETE FROM claims_search_fts;
      DELETE FROM search_index_pending;
    `);
    if (documentTables) {
      db.exec(`
        DELETE FROM library_search_fts;
        DELETE FROM workspace_search_fts;
      `);
    }
    db.exec(`
      INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
        SELECT 'message', id FROM messages WHERE role IN ('user', 'ailora');
      INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
        SELECT 'claim', id FROM claims WHERE status = 'active';
    `);
    if (documentTables) {
      db.exec(`
        INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
          SELECT 'library_item', id FROM library_items
          WHERE deleted_at IS NULL AND presentation_surface <> 'app_bundle';
        INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
          SELECT 'workspace_file', goal_id FROM goal_workspaces;
      `);
      if (hasGoalReadmeTable(db)) {
        db.exec(`
          INSERT OR IGNORE INTO search_index_pending (entity_kind, entity_id)
            SELECT 'workspace_file', goal_id FROM goal_workspace_readme;
        `);
      }
    }
  });
  return drainPendingQueues(db, dataDir, entityKinds, documentTables);
}
