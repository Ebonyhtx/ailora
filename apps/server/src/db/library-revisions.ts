import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AiloraError } from '@ailora/protocol';
import { z } from 'zod';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import { isInImmediateTx, onImmediateTxCommit, onImmediateTxRollback } from './tx.js';

export const LIBRARY_REVISION_DIR = 'library-revisions';
export const LIBRARY_REVISION_MAX_BYTES = 16 * 1024 * 1024;
export const LIBRARY_REVISION_MAX_CHARS = 4_000_000;

export const LibraryRevisionSummarySchema = z
  .object({
    kind: z.enum(['created', 'updated', 'restored']),
    title_before: z.string().max(2000).nullable(),
    title_after: z.string().max(2000),
    title_changed: z.boolean(),
    chars_before: z.number().int().min(0),
    chars_after: z.number().int().min(0),
    chars_delta: z.number().int(),
    lines_before: z.number().int().min(0),
    lines_after: z.number().int().min(0),
    lines_delta: z.number().int(),
    added_lines: z.number().int().min(0),
    removed_lines: z.number().int().min(0),
    added_chars: z.number().int().min(0),
    removed_chars: z.number().int().min(0),
    excerpt_before: z.string().max(200),
    excerpt_after: z.string().max(200),
    restored_from_rev: z.number().int().min(1).optional(),
  })
  .strict();

export type LibraryRevisionSummary = z.infer<typeof LibraryRevisionSummarySchema>;

export interface LibraryItemRevisionRecord {
  readonly item_id: string;
  readonly rev: number;
  readonly title: string;
  readonly content_hash: string;
  readonly storage_path: string;
  readonly bytes: number;
  readonly chars: number;
  readonly lines: number;
  readonly created_at: string;
  readonly summary: LibraryRevisionSummary;
  readonly human_summary: string;
}

export interface LibraryRevisionContentInput {
  readonly title: string;
  readonly text: string;
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

const REVISION_BINARY_MIME_RE = /^(?:image|video|audio|font)\//i;

/**
 * Revision snapshots are text-only and bounded: media/PDF or non-text/binary/oversized
 * single-file items still publish to Collection but simply keep no inline revision history.
 */
export function isLibraryRevisionEligibleMetadata(bytes: number, mimeType: string): boolean {
  if (bytes > LIBRARY_REVISION_MAX_BYTES) return false;
  const mime = mimeType.toLowerCase().split(';')[0]?.trim() ?? '';
  return !(REVISION_BINARY_MIME_RE.test(mime) || mime === 'application/pdf');
}

export function isLibraryRevisionEligibleContent(bytes: Buffer, mimeType: string): boolean {
  if (!isLibraryRevisionEligibleMetadata(bytes.byteLength, mimeType)) return false;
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
  return decoded.length === 0 || replacementCount / decoded.length <= 0.05;
}

function splitLines(text: string): string[] {
  return text === '' ? [] : text.split(/\r\n|\r|\n/);
}

function charCount(text: string): number {
  return Array.from(text).length;
}

function excerpt(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= 80) return compact;
  return `${compact.slice(0, 80)}…`;
}

function clampSummaryTitle(title: string): string {
  return title.length <= 200 ? title : `${title.slice(0, 200)}…`;
}

function countLineDiff(
  before: string,
  after: string,
): { readonly added_lines: number; readonly removed_lines: number } {
  const beforeLines = splitLines(before);
  const afterLines = splitLines(after);
  const beforeCounts = new Map<string, number>();
  const afterCounts = new Map<string, number>();
  for (const line of beforeLines) beforeCounts.set(line, (beforeCounts.get(line) ?? 0) + 1);
  for (const line of afterLines) afterCounts.set(line, (afterCounts.get(line) ?? 0) + 1);
  let added = 0;
  for (const [line, count] of afterCounts) {
    const base = beforeCounts.get(line) ?? 0;
    if (count > base) added += count - base;
  }
  let removed = 0;
  for (const [line, count] of beforeCounts) {
    const next = afterCounts.get(line) ?? 0;
    if (count > next) removed += count - next;
  }
  return { added_lines: added, removed_lines: removed };
}

function countCharDiff(
  before: string,
  after: string,
): { readonly added_chars: number; readonly removed_chars: number } {
  const a = Array.from(before);
  const b = Array.from(after);
  let prefix = 0;
  const minLength = Math.min(a.length, b.length);
  while (prefix < minLength && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < minLength - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix += 1;
  }
  return {
    added_chars: Math.max(0, b.length - prefix - suffix),
    removed_chars: Math.max(0, a.length - prefix - suffix),
  };
}

/** Deterministic, no-LLM revision summary computed purely from before/after text and titles. */
export function buildLibraryRevisionSummary(input: {
  readonly kind: 'created' | 'updated' | 'restored';
  readonly before: LibraryRevisionContentInput | null;
  readonly after: LibraryRevisionContentInput;
  readonly restoredFromRev?: number | undefined;
}): LibraryRevisionSummary {
  const before = input.before;
  const beforeText = before?.text ?? '';
  const afterText = input.after.text;
  const beforeTitle = before ? clampSummaryTitle(before.title) : null;
  const afterTitle = clampSummaryTitle(input.after.title);
  const charsBefore = charCount(beforeText);
  const charsAfter = charCount(afterText);
  const linesBefore = splitLines(beforeText).length;
  const linesAfter = splitLines(afterText).length;
  const lineDiff = countLineDiff(beforeText, afterText);
  const charDiff = countCharDiff(beforeText, afterText);
  return {
    kind: input.kind,
    title_before: beforeTitle,
    title_after: afterTitle,
    title_changed: beforeTitle !== null && beforeTitle !== afterTitle,
    chars_before: charsBefore,
    chars_after: charsAfter,
    chars_delta: charsAfter - charsBefore,
    lines_before: linesBefore,
    lines_after: linesAfter,
    lines_delta: linesAfter - linesBefore,
    added_lines: lineDiff.added_lines,
    removed_lines: lineDiff.removed_lines,
    added_chars: charDiff.added_chars,
    removed_chars: charDiff.removed_chars,
    excerpt_before: excerpt(beforeText),
    excerpt_after: excerpt(afterText),
    ...(input.restoredFromRev !== undefined
      ? { restored_from_rev: Math.max(1, Math.floor(input.restoredFromRev)) }
      : {}),
  };
}

/** Deterministic plain-language Chinese summary (API/fallback; UI localizes structured fields). */
export function formatLibraryRevisionHumanSummary(summary: LibraryRevisionSummary): string {
  if (summary.kind === 'created') {
    return `新建「${summary.title_after}」（${summary.lines_after} 行，${summary.chars_after} 字）${
      summary.excerpt_after ? `：${summary.excerpt_after}` : ''
    }`;
  }
  const parts: string[] = [];
  if (summary.kind === 'restored' && summary.restored_from_rev !== undefined) {
    parts.push(`从第 ${summary.restored_from_rev} 版恢复`);
  }
  if (summary.title_changed) {
    parts.push(`标题由「${summary.title_before ?? ''}」改为「${summary.title_after}」`);
  }
  if (summary.added_lines > 0) parts.push(`增加 ${summary.added_lines} 行`);
  if (summary.removed_lines > 0) parts.push(`减少 ${summary.removed_lines} 行`);
  if (summary.added_chars > 0) parts.push(`增加 ${summary.added_chars} 字`);
  if (summary.removed_chars > 0) parts.push(`减少 ${summary.removed_chars} 字`);
  if (parts.length === 0) parts.push('内容有改动');
  if (summary.excerpt_after) parts.push(`当前内容：${summary.excerpt_after}`);
  return parts.join('；');
}

export function libraryRevisionItemDir(itemId: string): string {
  return `${LIBRARY_REVISION_DIR}/${sha256Hex(itemId)}`;
}

export function libraryRevisionStoragePath(
  itemId: string,
  rev: number,
  contentHash: string,
): string {
  if (!Number.isInteger(rev) || rev < 1) {
    throw new AiloraError('ERR_VALIDATION', 'Revision number must be a positive integer');
  }
  if (!/^[0-9a-f]{64}$/.test(contentHash)) {
    throw new AiloraError('ERR_VALIDATION', 'Revision content hash is invalid');
  }
  return `${libraryRevisionItemDir(itemId)}/rev-${rev}-${contentHash}.bin`;
}

function isSafeRelativePath(dataDir: string, relPath: string): boolean {
  try {
    const safe = resolveSafeDataPath(dataDir, relPath);
    return safe.relPosix === `/${relPath.replace(/^\/+/, '')}`;
  } catch {
    return false;
  }
}

/**
 * Returns true when any existing path segment from `rootDir` to `absPath` (inclusive) is a
 * symbolic link or cannot be inspected safely. Callers use this before reading or deleting.
 */
export function pathTraversesSymlink(rootDir: string, absPath: string): boolean {
  const rootAbs = resolve(rootDir);
  const targetAbs = resolve(absPath);
  if (targetAbs !== rootAbs && !targetAbs.startsWith(rootAbs + sep)) return true;
  const rel = targetAbs === rootAbs ? '' : targetAbs.slice(rootAbs.length + 1);
  let cursor = rootAbs;
  for (const segment of rel.split(/[\\/]/).filter(Boolean)) {
    cursor = resolve(cursor, segment);
    if (cursor !== rootAbs && !cursor.startsWith(rootAbs + sep)) return true;
    try {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      return true;
    }
  }
  return false;
}

/**
 * Creates a directory chain strictly under `rootDir`, rejecting symbolic links at every
 * existing segment and never following an escaping target.
 */
export function ensureSafeSubdirectory(rootDir: string, relDir: string): string {
  const normalized = relDir.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
  const safe = resolveSafeDataPath(rootDir, normalized);
  const rootAbs = resolve(rootDir);
  let cursor = rootAbs;
  for (const segment of normalized.split('/').filter(Boolean)) {
    cursor = resolve(cursor, segment);
    if (cursor !== rootAbs && !cursor.startsWith(rootAbs + sep)) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Path escapes the data directory');
    }
    let st;
    try {
      st = lstatSync(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new AiloraError(
          'ERR_TX_INVARIANT',
          'Revision directory could not be inspected safely',
        );
      }
      try {
        mkdirSync(cursor);
        st = lstatSync(cursor);
      } catch {
        throw new AiloraError('ERR_TX_INVARIANT', 'Revision directory could not be created safely');
      }
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Path traverses a symbolic link');
    }
  }
  if (safe.absPath !== rootAbs && !safe.absPath.startsWith(rootAbs + sep)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Path escapes the data directory');
  }
  return safe.absPath;
}

/** Atomic file replacement with symlink-safe parent/target checks. */
export function writeSafeRevisionFile(dataDir: string, relPath: string, bytes: Buffer): string {
  if (!isSafeRelativePath(dataDir, relPath)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Revision path is not a safe relative path');
  }
  const safe = resolveSafeDataPath(dataDir, relPath);
  const parentDir = ensureSafeSubdirectory(dataDir, dirname(relPath).replaceAll('\\', '/'));
  try {
    const st = lstatSync(safe.absPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Revision target cannot be a symlink');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const tmpPath = resolve(parentDir, `.${randomUUID().slice(0, 8)}.tmp`);
  try {
    writeFileSync(tmpPath, bytes, { flag: 'wx' });
    try {
      const recheck = lstatSync(safe.absPath);
      if (recheck.isSymbolicLink() || !recheck.isFile()) {
        throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Revision target cannot be a symlink');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    renameSync(tmpPath, safe.absPath);
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // best-effort temp cleanup
    }
    if (error instanceof AiloraError) throw error;
    throw new AiloraError('ERR_TX_INVARIANT', 'Revision snapshot could not be written safely');
  }
  return safe.absPath;
}

export function readSafeRevisionFile(
  dataDir: string,
  relPath: string,
  expectedSha256: string,
  expectedBytes?: number | undefined,
): Buffer {
  if (!isSafeRelativePath(dataDir, relPath)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Revision path is not a safe relative path');
  }
  const safe = resolveSafeDataPath(dataDir, relPath);
  if (pathTraversesSymlink(dataDir, safe.absPath)) {
    throw new AiloraError('ERR_CONFLICT', 'Collection revision content is unavailable');
  }
  let st;
  try {
    st = lstatSync(safe.absPath);
  } catch {
    throw new AiloraError('ERR_CONFLICT', 'Collection revision content is unavailable');
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new AiloraError('ERR_CONFLICT', 'Collection revision content is unavailable');
  }
  if (st.size > LIBRARY_REVISION_MAX_BYTES || st.size > 64 * 1024 * 1024) {
    throw new AiloraError('ERR_CONFLICT', 'Collection revision content is corrupted');
  }
  if (expectedBytes !== undefined && st.size !== expectedBytes) {
    throw new AiloraError('ERR_CONFLICT', 'Collection revision content is corrupted');
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(safe.absPath);
  } catch {
    throw new AiloraError('ERR_CONFLICT', 'Collection revision content is unavailable');
  }
  if (
    (expectedBytes !== undefined && bytes.byteLength !== expectedBytes) ||
    sha256Hex(bytes) !== expectedSha256
  ) {
    throw new AiloraError('ERR_CONFLICT', 'Collection revision content is corrupted');
  }
  return bytes;
}

/** Purges snapshot directories for permanently deleted items (post-transaction, best effort). */
export function purgeLibraryRevisionFiles(
  db: DatabaseSync,
  dataDir: string,
  itemIds: Iterable<string>,
): void {
  for (const itemId of new Set(itemIds)) {
    try {
      const stillExists = db
        .prepare('SELECT 1 AS present FROM library_items WHERE id = ?')
        .get(itemId) as { present: number } | undefined;
      if (stillExists) continue;
      const relDir = libraryRevisionItemDir(itemId);
      if (!isSafeRelativePath(dataDir, relDir)) continue;
      const safe = resolveSafeDataPath(dataDir, relDir);
      if (pathTraversesSymlink(dataDir, safe.absPath)) continue;
      if (!existsSync(safe.absPath)) continue;
      const st = lstatSync(safe.absPath);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      rmSync(safe.absPath, { recursive: true, force: true });
    } catch {
      // Best effort; a later Day-0 reset removes the whole library-revisions tree.
    }
  }
}

/** Removes snapshot files inside an item's directory that no longer have metadata rows. */
export function pruneLibraryRevisionFilesForItem(
  db: DatabaseSync,
  dataDir: string,
  itemId: string,
): void {
  try {
    const relDir = libraryRevisionItemDir(itemId);
    if (!isSafeRelativePath(dataDir, relDir)) return;
    const safe = resolveSafeDataPath(dataDir, relDir);
    if (pathTraversesSymlink(dataDir, safe.absPath)) return;
    if (!existsSync(safe.absPath)) return;
    const st = lstatSync(safe.absPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    const rows = db
      .prepare('SELECT storage_path FROM library_item_revisions WHERE item_id = ?')
      .all(itemId) as Array<{ storage_path: string }>;
    const keep = new Set(rows.map((row) => row.storage_path.split('/').at(-1) ?? ''));
    for (const entry of readdirSync(safe.absPath)) {
      if (keep.has(entry)) continue;
      try {
        const full = resolve(safe.absPath, entry);
        if (!full.startsWith(safe.absPath + sep)) continue;
        const est = lstatSync(full);
        if (est.isFile() && !est.isSymbolicLink()) rmSync(full, { force: true });
      } catch {
        // Best effort cleanup of stale snapshot files.
      }
    }
  } catch {
    // Best effort; backup restore remains consistent through metadata rows.
  }
}

function parseSummary(raw: string): LibraryRevisionSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AiloraError('ERR_TX_INVARIANT', 'Collection revision summary is corrupted');
  }
  const result = LibraryRevisionSummarySchema.safeParse(parsed);
  if (!result.success) {
    throw new AiloraError('ERR_TX_INVARIANT', 'Collection revision summary is invalid');
  }
  return result.data;
}

interface RevisionRow {
  readonly item_id: string;
  readonly rev: number;
  readonly title: string;
  readonly content_hash: string;
  readonly storage_path: string;
  readonly bytes: number;
  readonly chars: number;
  readonly lines: number;
  readonly change_summary_json: string;
  readonly created_at: string;
}

function mapRevisionRow(row: RevisionRow): LibraryItemRevisionRecord {
  const summary = parseSummary(row.change_summary_json);
  return {
    item_id: row.item_id,
    rev: row.rev,
    title: row.title,
    content_hash: row.content_hash,
    storage_path: row.storage_path,
    bytes: row.bytes,
    chars: row.chars,
    lines: row.lines,
    created_at: row.created_at,
    summary,
    human_summary: formatLibraryRevisionHumanSummary(summary),
  };
}

export function listLibraryItemRevisions(
  db: DatabaseSync,
  itemId: string,
): readonly LibraryItemRevisionRecord[] {
  const rows = db
    .prepare(
      `SELECT item_id, rev, title, content_hash, storage_path, bytes, chars, lines,
              change_summary_json, created_at
       FROM library_item_revisions WHERE item_id = ? ORDER BY rev DESC`,
    )
    .all(itemId) as unknown as RevisionRow[];
  return rows.map(mapRevisionRow);
}

export function getLibraryItemRevision(
  db: DatabaseSync,
  itemId: string,
  rev: number,
): LibraryItemRevisionRecord | null {
  if (!Number.isInteger(rev) || rev < 1) return null;
  const row = db
    .prepare(
      `SELECT item_id, rev, title, content_hash, storage_path, bytes, chars, lines,
              change_summary_json, created_at
       FROM library_item_revisions WHERE item_id = ? AND rev = ?`,
    )
    .get(itemId, rev) as unknown as RevisionRow | undefined;
  return row ? mapRevisionRow(row) : null;
}

export function nextLibraryRevisionNumber(db: DatabaseSync, itemId: string): number {
  const row = db
    .prepare(
      'SELECT COALESCE(MAX(rev), 0) AS max_rev FROM library_item_revisions WHERE item_id = ?',
    )
    .get(itemId) as { max_rev: number };
  return Number(row.max_rev) + 1;
}

/**
 * Writes a snapshot file and inserts its metadata row. Must run inside an active
 * `BEGIN IMMEDIATE` transaction so a rollback removes the newly written snapshot file.
 */
export function insertLibraryRevisionSnapshot(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly itemId: string;
  readonly rev: number;
  readonly title: string;
  readonly bytes: Buffer;
  readonly createdAt: string;
  readonly summary: LibraryRevisionSummary;
}): LibraryItemRevisionRecord {
  if (!isInImmediateTx(input.db)) {
    throw new AiloraError(
      'ERR_TX_INVARIANT',
      'Collection revision snapshot must be written inside BEGIN IMMEDIATE',
    );
  }
  if (input.bytes.byteLength > LIBRARY_REVISION_MAX_BYTES) {
    throw new AiloraError('ERR_VALIDATION', 'Collection revision content is too large');
  }
  const text = input.bytes.toString('utf8');
  const contentHash = sha256Hex(input.bytes);
  const storagePath = libraryRevisionStoragePath(input.itemId, input.rev, contentHash);
  const absPath = writeSafeRevisionFile(input.dataDir, storagePath, input.bytes);
  onImmediateTxRollback(input.db, () => {
    try {
      if (existsSync(absPath)) rmSync(absPath, { force: true });
    } catch {
      // Best effort; invalid metadata rows are rolled back with the transaction.
    }
  });
  input.db
    .prepare(
      `INSERT INTO library_item_revisions
         (item_id, rev, title, content_hash, storage_path, bytes, chars, lines,
          change_summary_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.itemId,
      input.rev,
      input.title,
      contentHash,
      storagePath,
      input.bytes.byteLength,
      charCount(text),
      splitLines(text).length,
      JSON.stringify(input.summary),
      input.createdAt,
    );
  const stored = getLibraryItemRevision(input.db, input.itemId, input.rev);
  if (!stored) throw new AiloraError('ERR_TX_INVARIANT', 'Collection revision was not stored');
  return stored;
}

export function createInitialLibraryRevision(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly itemId: string;
  readonly title: string;
  readonly bytes: Buffer;
  readonly createdAt: string;
}): LibraryItemRevisionRecord {
  const text = input.bytes.toString('utf8');
  const summary = buildLibraryRevisionSummary({
    kind: 'created',
    before: null,
    after: { title: input.title, text },
  });
  return insertLibraryRevisionSnapshot({
    db: input.db,
    dataDir: input.dataDir,
    itemId: input.itemId,
    rev: 1,
    title: input.title,
    bytes: input.bytes,
    createdAt: input.createdAt,
    summary,
  });
}

export interface LibraryRevisionReadResult {
  readonly revision: LibraryItemRevisionRecord;
  readonly data: Buffer;
  readonly text: string;
}

export function readLibraryRevisionContent(
  db: DatabaseSync,
  dataDir: string,
  itemId: string,
  rev: number,
): LibraryRevisionReadResult {
  const revision = getLibraryItemRevision(db, itemId, rev);
  if (!revision) {
    throw new AiloraError('ERR_NOT_FOUND', `Collection revision ${rev} not found`);
  }
  const canonicalPath = libraryRevisionStoragePath(itemId, rev, revision.content_hash);
  if (revision.storage_path !== canonicalPath) {
    throw new AiloraError('ERR_CONFLICT', 'Collection revision metadata is corrupted');
  }
  const data = readSafeRevisionFile(
    dataDir,
    revision.storage_path,
    revision.content_hash,
    revision.bytes,
  );
  return { revision, data, text: data.toString('utf8') };
}

/** Reads the current main file bytes of a single-file Collection item safely (bounded). */
export function readCurrentLibraryItemBytes(
  dataDir: string,
  storagePath: string,
  expectedBytes?: number | undefined,
  expectedHash?: string | undefined,
): Buffer | null {
  const conflict = (): AiloraError =>
    new AiloraError('ERR_CONFLICT', 'Collection current content could not be read safely');
  let safe: ReturnType<typeof resolveSafeDataPath>;
  try {
    safe = resolveSafeDataPath(dataDir, storagePath);
  } catch {
    throw conflict();
  }
  if (pathTraversesSymlink(dataDir, safe.absPath)) throw conflict();
  let st;
  try {
    st = lstatSync(safe.absPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw conflict();
  }
  if (st.isSymbolicLink() || !st.isFile()) throw conflict();
  if (st.size > LIBRARY_REVISION_MAX_BYTES) throw conflict();
  if (expectedBytes !== undefined && st.size !== expectedBytes) throw conflict();
  let bytes: Buffer;
  try {
    bytes = readFileSync(safe.absPath);
  } catch {
    throw conflict();
  }
  if (
    bytes.byteLength !== st.size ||
    (expectedBytes !== undefined && bytes.byteLength !== expectedBytes) ||
    (expectedHash !== undefined && sha256Hex(bytes) !== expectedHash)
  ) {
    throw conflict();
  }
  return bytes;
}

/**
 * Atomically replaces a Collection main file inside an active transaction. On rollback the
 * previous bytes are restored (or the new file is removed) so a failed write/commit cannot
 * leave main content and revision metadata out of sync.
 */
export function writeCurrentLibraryFileAtomic(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly storagePath: string;
  readonly bytes: Buffer;
  readonly previousBytes: Buffer | null;
}): string {
  if (!isInImmediateTx(input.db)) {
    throw new AiloraError(
      'ERR_TX_INVARIANT',
      'Collection main file replacement must run inside BEGIN IMMEDIATE',
    );
  }
  const rel = input.storagePath.replace(/^\/+/, '');
  const parentRel = dirname(rel).replaceAll('\\', '/');
  ensureSafeSubdirectory(input.dataDir, parentRel === '.' ? '' : parentRel);
  const absPath = writeSafeRevisionFile(input.dataDir, rel, input.bytes);
  onImmediateTxRollback(input.db, () => {
    try {
      if (input.previousBytes) {
        let st: ReturnType<typeof lstatSync> | null = null;
        try {
          st = lstatSync(absPath);
        } catch {
          st = null;
        }
        if (!st || (!st.isSymbolicLink() && st.isFile())) {
          const tmpPath = resolve(dirname(absPath), `.${randomUUID().slice(0, 8)}.tmp`);
          writeFileSync(tmpPath, input.previousBytes, { flag: 'wx' });
          renameSync(tmpPath, absPath);
        }
      } else if (existsSync(absPath)) {
        const st = lstatSync(absPath);
        if (st.isFile() && !st.isSymbolicLink()) rmSync(absPath, { force: true });
      }
    } catch {
      // Best effort rollback of main content; revision rows also roll back with the tx.
    }
  });
  return absPath;
}

/**
 * Atomically replaces a Collection main file without creating/snapshotting a revision (used
 * for media, binary or >16 MiB worker publications). A same-directory backup rename preserves
 * the previous file on transaction rollback without reading unbounded bytes into memory.
 */
export function writeCurrentLibraryFileUnversionedAtomic(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly storagePath: string;
  readonly bytes: Buffer;
}): string {
  if (!isInImmediateTx(input.db)) {
    throw new AiloraError(
      'ERR_TX_INVARIANT',
      'Collection main file replacement must run inside BEGIN IMMEDIATE',
    );
  }
  const rel = input.storagePath.replace(/^\/+/, '');
  const parentRel = dirname(rel).replaceAll('\\', '/');
  ensureSafeSubdirectory(input.dataDir, parentRel === '.' ? '' : parentRel);
  let safe: ReturnType<typeof resolveSafeDataPath>;
  try {
    safe = resolveSafeDataPath(input.dataDir, rel);
  } catch {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Collection path is not safe');
  }
  if (pathTraversesSymlink(input.dataDir, safe.absPath)) {
    throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Path traverses a symbolic link');
  }
  let hadExisting = false;
  try {
    const st = lstatSync(safe.absPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new AiloraError('ERR_AUTH_FORBIDDEN', 'Collection target must be a regular file');
    }
    hadExisting = true;
  } catch (error) {
    if (error instanceof AiloraError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new AiloraError('ERR_TX_INVARIANT', 'Collection target could not be inspected safely');
    }
  }
  const parentDir = resolve(dirname(safe.absPath));
  const token = randomUUID().slice(0, 8);
  const tmpPath = resolve(parentDir, `.${token}.tmp`);
  const backupPath = resolve(parentDir, `.${token}.prev`);
  let backupCreated = false;
  let installed = false;
  try {
    writeFileSync(tmpPath, input.bytes, { flag: 'wx' });
    if (hadExisting) {
      renameSync(safe.absPath, backupPath);
      backupCreated = true;
    }
    renameSync(tmpPath, safe.absPath);
    installed = true;
  } catch (error) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // best effort temp cleanup
    }
    if (backupCreated && !installed) {
      try {
        renameSync(backupPath, safe.absPath);
      } catch {
        // best effort restore
      }
    }
    if (error instanceof AiloraError) throw error;
    throw new AiloraError('ERR_TX_INVARIANT', 'Collection content could not be written safely');
  }
  onImmediateTxRollback(input.db, () => {
    try {
      if (installed && existsSync(safe.absPath)) {
        const st = lstatSync(safe.absPath);
        if (st.isFile() && !st.isSymbolicLink()) rmSync(safe.absPath, { force: true });
      }
      if (backupCreated && existsSync(backupPath)) renameSync(backupPath, safe.absPath);
    } catch {
      // Best effort rollback; the backup file remains as a recovery artifact.
    }
  });
  onImmediateTxCommit(input.db, () => {
    try {
      if (backupCreated && existsSync(backupPath)) rmSync(backupPath, { force: true });
    } catch {
      // Best effort cleanup of the rollback backup.
    }
  });
  return safe.absPath;
}

/** Convenience for validating a legacy/imported current main file size/hash before snapshot. */
export function isSafeLibraryRevisionBytes(bytes: Buffer): boolean {
  return bytes.byteLength <= LIBRARY_REVISION_MAX_BYTES;
}

export function buildRevisionContent(input: {
  readonly title: string;
  readonly bytes: Buffer | string;
}): LibraryRevisionContentInput {
  return {
    title: input.title,
    text: typeof input.bytes === 'string' ? input.bytes : input.bytes.toString('utf8'),
  };
}

export function ensureLibraryRevisionDirectoryIsEmptySafe(dataDir: string): boolean {
  try {
    const safe = resolveSafeDataPath(dataDir, LIBRARY_REVISION_DIR);
    if (pathTraversesSymlink(dataDir, safe.absPath)) return false;
    if (!existsSync(safe.absPath)) return true;
    const st = statSync(safe.absPath);
    return st.isDirectory() && !lstatSync(safe.absPath).isSymbolicLink();
  } catch {
    return false;
  }
}

export interface LibraryItemRevisionRow {
  readonly id: string;
  readonly title: string;
  readonly mime_type: string;
  readonly storage_path: string;
  readonly bytes: number;
  readonly content_hash: string;
  readonly presentation_surface: string;
  readonly deleted_at: string | null;
}

export interface LibraryContentChangeResult {
  readonly changed: boolean;
  readonly item: Record<string, unknown>;
  readonly revision: LibraryItemRevisionRecord | null;
  readonly revision_count: number;
}

/**
 * Applies a single-file Collection content change/restore inside the caller's active
 * transaction. Creates a baseline revision for legacy items on first edit, skips duplicate
 * versions when the content hash is unchanged, atomically replaces the main file with
 * rollback restoration, and returns the new latest revision.
 */
export function applySingleFileLibraryChange(input: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly itemId: string;
  readonly title: string;
  readonly bytes: Buffer;
  readonly nowIso: string;
  readonly kind: 'updated' | 'restored';
  /** MIME type of the incoming bytes; defaults to the item's existing MIME type. */
  readonly mimeType?: string | undefined;
  readonly restoredFromRev?: number | undefined;
  /** Used when an existing single-file item is relinked to a canonical new path. */
  readonly storagePathOverride?: string | undefined;
  /** Internal lifecycle transitions (e.g. an app_bundle board republished as micro-card). */
  readonly allowAppBundleConversion?: boolean | undefined;
}): LibraryContentChangeResult {
  if (!isInImmediateTx(input.db)) {
    throw new AiloraError(
      'ERR_TX_INVARIANT',
      'Collection content change must run inside BEGIN IMMEDIATE',
    );
  }
  if (input.bytes.byteLength > LIBRARY_REVISION_MAX_BYTES) {
    throw new AiloraError('ERR_VALIDATION', 'Collection content is too large for revision history');
  }
  const existing = input.db
    .prepare(
      `SELECT id, title, mime_type, storage_path, bytes, content_hash, presentation_surface, deleted_at
       FROM library_items WHERE id = ?`,
    )
    .get(input.itemId) as LibraryItemRevisionRow | undefined;
  if (!existing || existing.deleted_at !== null) {
    throw new AiloraError('ERR_NOT_FOUND', `Collection item "${input.itemId}" not found`);
  }
  const wasAppBundle = existing.presentation_surface === 'app_bundle';
  if (wasAppBundle && !input.allowAppBundleConversion) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'App bundle items contain multiple files and cannot be edited as inline text',
      { httpStatus: 409 },
    );
  }
  const nextMimeType = input.mimeType ?? existing.mime_type;
  if (!isLibraryRevisionEligibleContent(input.bytes, nextMimeType)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Collection item content is not a text document eligible for inline revision history',
      { httpStatus: 409 },
    );
  }
  const targetStoragePath = input.storagePathOverride ?? existing.storage_path;
  const samePath = targetStoragePath === existing.storage_path;
  const nextHash = sha256Hex(input.bytes);
  const latestBefore = getLatestRevision(input.db, input.itemId);
  const titleChanged = input.title !== existing.title;
  // A bundle has no single-file body to snapshot; a relinked item may read old bytes from its
  // previous canonical path. Missing files (ENOENT) are allowed for real content changes, but
  // unreadable/corrupt/oversized main content fails closed instead of being treated as absent.
  const oldBytes = wasAppBundle
    ? null
    : readCurrentLibraryItemBytes(
        input.dataDir,
        existing.storage_path,
        existing.bytes,
        existing.content_hash,
      );
  if (oldBytes !== null && !isLibraryRevisionEligibleContent(oldBytes, existing.mime_type)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Collection current content is not a text document eligible for inline revision history',
      { httpStatus: 409 },
    );
  }
  // Only an exact content+title match is an honest no-op. Restoring an older title while the
  // body already matches still records a restored revision. Even a no-op validates that the
  // current main file really exists and matches metadata (missing/corrupt fails closed).
  const exactNoop =
    nextHash === existing.content_hash && !(input.kind === 'restored' && titleChanged);
  if (exactNoop && samePath && !wasAppBundle) {
    if (oldBytes === null) {
      throw new AiloraError('ERR_CONFLICT', 'Collection current content is unavailable');
    }
    if (titleChanged) {
      input.db
        .prepare('UPDATE library_items SET title = ? WHERE id = ?')
        .run(input.title, input.itemId);
    }
    const item = input.db
      .prepare('SELECT * FROM library_items WHERE id = ?')
      .get(input.itemId) as Record<string, unknown>;
    return {
      changed: false,
      item,
      revision: latestBefore,
      revision_count: latestBefore ? latestBefore.rev : 0,
    };
  }
  const previousTargetBytes = samePath
    ? oldBytes
    : readCurrentLibraryItemBytes(input.dataDir, targetStoragePath);
  const oldText = oldBytes ? oldBytes.toString('utf8') : '';
  const maxRevBefore = latestBefore ? latestBefore.rev : 0;
  let nextRev = maxRevBefore + 1;
  if (maxRevBefore === 0 && oldBytes) {
    const baselineSummary = buildLibraryRevisionSummary({
      kind: 'created',
      before: null,
      after: { title: existing.title, text: oldText },
    });
    insertLibraryRevisionSnapshot({
      db: input.db,
      dataDir: input.dataDir,
      itemId: input.itemId,
      rev: 1,
      title: existing.title,
      bytes: oldBytes,
      createdAt: input.nowIso,
      summary: baselineSummary,
    });
    nextRev = 2;
  }
  const newText = input.bytes.toString('utf8');
  const summary = buildLibraryRevisionSummary({
    kind: input.kind,
    before: oldBytes ? { title: existing.title, text: oldText } : null,
    after: { title: input.title, text: newText },
    ...(input.restoredFromRev !== undefined ? { restoredFromRev: input.restoredFromRev } : {}),
  });
  const revision = insertLibraryRevisionSnapshot({
    db: input.db,
    dataDir: input.dataDir,
    itemId: input.itemId,
    rev: nextRev,
    title: input.title,
    bytes: input.bytes,
    createdAt: input.nowIso,
    summary,
  });
  writeCurrentLibraryFileAtomic({
    db: input.db,
    dataDir: input.dataDir,
    storagePath: targetStoragePath,
    bytes: input.bytes,
    previousBytes: previousTargetBytes,
  });
  if (samePath) {
    input.db
      .prepare('UPDATE library_items SET title = ?, bytes = ?, content_hash = ? WHERE id = ?')
      .run(input.title, input.bytes.byteLength, nextHash, input.itemId);
  } else {
    input.db
      .prepare(
        'UPDATE library_items SET title = ?, bytes = ?, content_hash = ?, storage_path = ? WHERE id = ?',
      )
      .run(input.title, input.bytes.byteLength, nextHash, targetStoragePath, input.itemId);
  }
  const item = input.db
    .prepare('SELECT * FROM library_items WHERE id = ?')
    .get(input.itemId) as Record<string, unknown>;
  return { changed: true, item, revision, revision_count: revision.rev };
}

function getLatestRevision(db: DatabaseSync, itemId: string): LibraryItemRevisionRecord | null {
  const row = db
    .prepare(
      `SELECT item_id, rev, title, content_hash, storage_path, bytes, chars, lines,
              change_summary_json, created_at
       FROM library_item_revisions WHERE item_id = ? ORDER BY rev DESC LIMIT 1`,
    )
    .get(itemId) as unknown as RevisionRow | undefined;
  return row ? mapRevisionRow(row) : null;
}
