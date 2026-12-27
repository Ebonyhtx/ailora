import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import {
  MANAGED_WORKSPACE_README_PATH,
  SEARCH_DOCUMENT_MAX_BYTES,
  buildSearchFtsQuery,
  extractMessageSearchText,
  flushSearchIndex,
  goalBlobRelPath,
  pathTraversesSymlink,
  readCasBlob,
} from '../../db/index.js';
import {
  extractReadableDocumentText,
  isExtractableOfficeDocument,
  isPlainTextMime,
} from '../../config/office-preview.js';
import {
  guessMimeType,
  isBlockedFsPath,
  isSensitiveFsPath,
  resolveSafeDataPath,
} from '../library-fs.js';
import { type HonoEnv, type InteractionRouteDeps } from './shared.js';

const MAX_SNIPPET_CHARS = 160;
const MAX_DEVICE_SCAN_ENTRIES = 500;
const MAX_DEVICE_READ_FILES = 80;
const MAX_DEVICE_READ_BYTES = 256 * 1024;
const DEVICE_TEXT_EXTENSION_RE =
  /\.(?:md|markdown|txt|text|json|jsonc|ts|tsx|mts|cts|js|jsx|mjs|cjs|css|html?|xhtml|xml|svg|sql|yml|yaml|toml|ini|csv|tsv|log|py|rb|php|go|rs|java|c|h|cpp|hpp|cs|sh|bash|zsh|ps1)$/i;

function compactWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function makeSnippet(text: string, query: string, maxChars = MAX_SNIPPET_CHARS): string {
  const compact = compactWhitespace(text);
  if (!compact) return '';
  const lower = compact.toLowerCase();
  const candidates = [query.toLowerCase(), ...query.toLowerCase().split(/\s+/)]
    .map((token) => token.trim())
    .filter(Boolean);
  let hitIndex = -1;
  let hitLength = 0;
  for (const candidate of candidates) {
    const idx = lower.indexOf(candidate);
    if (idx >= 0 && (hitIndex < 0 || idx < hitIndex)) {
      hitIndex = idx;
      hitLength = candidate.length;
    }
  }
  if (maxChars <= 1) return compact.slice(0, Math.max(0, maxChars));
  if (hitIndex < 0) {
    return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`;
  }
  const start = Math.max(0, hitIndex - 48);
  const end = Math.min(compact.length, hitIndex + hitLength + 72);
  const leading = start > 0 ? 1 : 0;
  let needsSuffix = end < compact.length;
  let budget = Math.max(1, maxChars - leading - (needsSuffix ? 1 : 0));
  let boundedEnd = Math.min(end, start + budget);
  if (boundedEnd < end) {
    needsSuffix = true;
    budget = Math.max(1, maxChars - leading - 1);
    boundedEnd = Math.min(end, start + budget);
  }
  const bounded = compact.slice(start, boundedEnd);
  const result = `${leading ? '…' : ''}${bounded}${needsSuffix ? '…' : ''}`;
  return result.length > maxChars ? result.slice(0, maxChars) : result;
}

function readLibraryDocumentSnippet(
  dataDir: string,
  storagePath: string,
  query: string,
  meta?: { readonly title?: string; readonly mimeType?: string },
): string | null {
  try {
    const safe = resolveSafeDataPath(dataDir, storagePath);
    if (pathTraversesSymlink(dataDir, safe.absPath)) return null;
    const st = lstatSync(safe.absPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > SEARCH_DOCUMENT_MAX_BYTES) return null;
    const rawBytes = readFileSync(safe.absPath);
    if (meta && isExtractableOfficeDocument(meta.mimeType ?? '', meta.title ?? storagePath)) {
      const extracted = extractReadableDocumentText({
        title: meta.title ?? storagePath,
        mimeType: meta.mimeType ?? '',
        bytes: rawBytes,
        maxChars: SEARCH_DOCUMENT_MAX_BYTES,
      });
      return extracted.text ? makeSnippet(extracted.text, query) : null;
    }
    const text = rawBytes.toString('utf8');
    if (text.includes('\u0000')) return null;
    return makeSnippet(text, query);
  } catch {
    return null;
  }
}

function readWorkspaceDocumentSnippet(
  db: InteractionRouteDeps['db'],
  dataDir: string,
  input: {
    readonly goalId: string;
    readonly path: string;
    readonly rev: number;
    readonly query: string;
  },
): string | null {
  try {
    if (input.path === MANAGED_WORKSPACE_README_PATH) {
      const row = db
        .prepare('SELECT content_md FROM goal_workspace_readme WHERE goal_id = ?')
        .get(input.goalId) as { content_md: string } | undefined;
      if (row) {
        return makeSnippet(row.content_md.replace(/<!--[\s\S]*?-->/g, ' '), input.query);
      }
    }
    const file = db
      .prepare(
        `SELECT blob_sha256, bytes FROM goal_files
         WHERE goal_id = ? AND rev = ? AND path = ?`,
      )
      .get(input.goalId, input.rev, input.path) as
      { blob_sha256: string; bytes: number } | undefined;
    if (!file || file.bytes > SEARCH_DOCUMENT_MAX_BYTES) return null;
    const abs = resolveSafeDataPath(dataDir, goalBlobRelPath(input.goalId, file.blob_sha256));
    if (pathTraversesSymlink(dataDir, abs.absPath)) return null;
    const st = lstatSync(abs.absPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > SEARCH_DOCUMENT_MAX_BYTES) return null;
    const data = readCasBlob(
      dataDir,
      goalBlobRelPath(input.goalId, file.blob_sha256),
      file.blob_sha256,
    );
    if (data.byteLength !== file.bytes) return null;
    const text = data.toString('utf8');
    if (text.includes('\u0000')) return null;
    return makeSnippet(text, input.query);
  } catch {
    return null;
  }
}

function isDeviceTextCandidate(path: string, mime: string): boolean {
  const base = path.split('/').at(-1) ?? '';
  if (base && !base.startsWith('.') && !base.includes('.')) return true;
  const lowerMime = mime.toLowerCase();
  if (
    lowerMime.startsWith('image/') ||
    lowerMime.startsWith('video/') ||
    lowerMime.startsWith('audio/') ||
    lowerMime === 'application/pdf'
  ) {
    return false;
  }
  return isPlainTextMime(lowerMime) || DEVICE_TEXT_EXTENSION_RE.test(path);
}

function isLikelyDeviceText(bytes: Buffer): boolean {
  if (bytes.byteLength === 0) return false;
  const sampleLength = Math.min(bytes.byteLength, 4096);
  for (let index = 0; index < sampleLength; index += 1) {
    const byte = bytes[index]!;
    if (byte === 0) return false;
  }
  const text = bytes.toString('utf8');
  const replacementCount = (text.match(/\uFFFD/g) ?? []).length;
  return text.length > 0 && replacementCount / text.length <= 0.05;
}

export function registerSearchRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const workspaceDataDir = deps.workspaceDataDir;
  app.get('/api/search', (c) => {
    const q = (c.req.query('q') ?? '').trim().slice(0, 120);
    if (!q) {
      return c.json({
        claims: [],
        messages: [],
        library_items: [],
        boards: [],
        goals: [],
        workspace_files: [],
        workspace_documents: [],
      });
    }
    flushSearchIndex(deps.db, workspaceDataDir);
    const escapedLike = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    const qLower = q.toLowerCase();

    const claimCandidates = deps.steward.recallClaims({ query: q, limit: 15 });
    const likeClaimRows = deps.db
      .prepare(
        `SELECT * FROM claims
       WHERE status = 'active' AND tier != 'pending'
         AND (text LIKE ? ESCAPE '\\' OR source_quote LIKE ? ESCAPE '\\')
       ORDER BY salience DESC, updated_at DESC
       LIMIT 15`,
      )
      .all(escapedLike, escapedLike) as Array<{
      id: string;
      topic: string;
      text: string;
      source_quote: string;
    }>;

    const claimSeen = new Set<string>();
    const claims: Array<{ claim: unknown; score: number }> = [];
    for (const row of likeClaimRows) {
      claimSeen.add(row.id);
      claims.push({ claim: row, score: 1 });
    }
    for (const entry of claimCandidates) {
      if (claimSeen.has(entry.claim.id)) continue;
      if (
        entry.claim.text.toLowerCase().includes(qLower) ||
        entry.claim.source_quote.toLowerCase().includes(qLower) ||
        entry.score >= 0.35
      ) {
        claimSeen.add(entry.claim.id);
        claims.push(entry);
      }
    }

    const ftsQuery = buildSearchFtsQuery(q, { maxTokens: 6 });

    const ftsMessages = ftsQuery
      ? (deps.db
          .prepare(
            `SELECT m.id, m.thread_id, m.role, m.content_json, m.created_at
           FROM messages_search_fts
           JOIN messages m ON m.id = messages_search_fts.message_id
           JOIN threads t ON t.id = m.thread_id AND t.kind <> 'workspace'
           WHERE messages_search_fts MATCH ?
             AND m.role IN ('user', 'ailora')
           LIMIT 15`,
          )
          .all(ftsQuery) as Array<{
          id: string;
          thread_id: string;
          role: string;
          content_json: string;
          created_at: string;
        }>)
      : [];

    const likeMessages = deps.db
      .prepare(
        `SELECT m.id, m.thread_id, m.role, m.content_json, m.created_at
       FROM messages m
       JOIN threads t ON t.id = m.thread_id AND t.kind <> 'workspace'
       WHERE m.role IN ('user', 'ailora')
         AND m.content_json LIKE ? ESCAPE '\\'
       ORDER BY m.created_at DESC
       LIMIT 15`,
      )
      .all(escapedLike) as Array<{
      id: string;
      thread_id: string;
      role: string;
      content_json: string;
      created_at: string;
    }>;

    const msgMap = new Map<string, (typeof ftsMessages)[number]>();
    for (const row of ftsMessages) msgMap.set(row.id, row);
    for (const row of likeMessages) {
      if (!msgMap.has(row.id)) msgMap.set(row.id, row);
    }

    const threadRows = deps.db
      .prepare("SELECT id, title FROM threads WHERE kind <> 'workspace'")
      .all() as Array<{
      id: string;
      title: string;
    }>;
    const threadTitles = new Map(threadRows.map((t) => [t.id, t.title]));
    const makeMessageSnippet = (raw: string): string => {
      const text = extractMessageSearchText(raw);
      return makeSnippet(text || raw, q);
    };

    const messages = Array.from(msgMap.values())
      .slice(0, 15)
      .map((m) => {
        return {
          ...m,
          snippet: makeMessageSnippet(m.content_json),
          thread_title: threadTitles.get(m.thread_id) ?? '',
        };
      });

    const libraryRows = deps.db
      .prepare(
        `SELECT id, title, artifact_kind, mime_type, bytes, tags_json, created_at
       FROM library_items
       WHERE deleted_at IS NULL
         AND (title LIKE ? ESCAPE '\\' OR tags_json LIKE ? ESCAPE '\\')
       ORDER BY created_at DESC
       LIMIT 15`,
      )
      .all(escapedLike, escapedLike) as Array<{
      id: string;
      title: string;
      artifact_kind: string;
      mime_type: string;
      bytes: number;
      tags_json: string | null;
      created_at: string;
    }>;
    const librarySeen = new Set<string>();
    const libraryItems: Array<Record<string, unknown>> = [];
    for (const row of libraryRows) {
      librarySeen.add(row.id);
      const titleMatch = row.title.toLowerCase().includes(qLower);
      libraryItems.push({
        ...row,
        source: 'collection',
        match_kind: titleMatch ? 'title' : 'tags',
        snippet: titleMatch
          ? makeSnippet(row.title, q)
          : makeSnippet(
              (row.tags_json ?? '')
                .replace(/[[\]"']/g, ' ')
                .replace(/\s+/g, ' ')
                .trim(),
              q,
            ),
        open: { kind: 'collection_item', item_id: row.id },
      });
    }
    if (ftsQuery && libraryItems.length < 15) {
      const ftsLibraryRows = deps.db
        .prepare(
          `SELECT l.id, l.title, l.artifact_kind, l.mime_type, l.bytes, l.tags_json,
                  l.created_at, l.storage_path
           FROM library_search_fts
           JOIN library_items l ON l.id = library_search_fts.item_id
           WHERE library_search_fts MATCH ?
             AND l.deleted_at IS NULL
             AND l.presentation_surface <> 'app_bundle'
           ORDER BY bm25(library_search_fts) ASC, l.created_at DESC
           LIMIT 15`,
        )
        .all(ftsQuery) as Array<{
        id: string;
        title: string;
        artifact_kind: string;
        mime_type: string;
        bytes: number;
        tags_json: string | null;
        created_at: string;
        storage_path: string;
      }>;
      for (const row of ftsLibraryRows) {
        if (libraryItems.length >= 15) break;
        if (librarySeen.has(row.id)) continue;
        librarySeen.add(row.id);
        const snippet =
          readLibraryDocumentSnippet(deps.workspaceDataDir, row.storage_path, q, {
            title: row.title,
            mimeType: row.mime_type,
          }) ?? makeSnippet(row.title, q);
        libraryItems.push({
          id: row.id,
          title: row.title,
          artifact_kind: row.artifact_kind,
          mime_type: row.mime_type,
          bytes: row.bytes,
          tags_json: row.tags_json,
          created_at: row.created_at,
          source: 'collection',
          match_kind: 'content',
          snippet,
          open: { kind: 'collection_item', item_id: row.id },
        });
      }
    }

    const workspaceDocuments: Array<Record<string, unknown>> = [];
    if (ftsQuery) {
      const workspaceRows = deps.db
        .prepare(
          `SELECT f.goal_id, f.rev, f.path, g.title AS goal_title
           FROM workspace_search_fts f
           JOIN goals g ON g.id = f.goal_id
           WHERE workspace_search_fts MATCH ?
           ORDER BY bm25(workspace_search_fts) ASC, f.goal_id ASC, f.path ASC
           LIMIT 15`,
        )
        .all(ftsQuery) as Array<{
        goal_id: string;
        rev: number;
        path: string;
        goal_title: string;
      }>;
      for (const row of workspaceRows) {
        const snippet =
          readWorkspaceDocumentSnippet(deps.db, workspaceDataDir, {
            goalId: row.goal_id,
            path: row.path,
            rev: row.rev,
            query: q,
          }) ?? makeSnippet(row.path, q);
        workspaceDocuments.push({
          goal_id: row.goal_id,
          goal_title: row.goal_title,
          path: row.path,
          name: row.path.split('/').at(-1) ?? row.path,
          rev: row.rev,
          source: 'workspace',
          match_kind: 'content',
          snippet,
          open: {
            kind: 'workspace_file',
            goal_id: row.goal_id,
            path: row.path,
            rev: row.rev,
          },
        });
      }
    }

    const boardRows = deps.db
      .prepare(
        `SELECT id, slug, title, kind, config_json, updated_at
       FROM boards
       WHERE deleted_at IS NULL
       ORDER BY updated_at DESC
       LIMIT 300`,
      )
      .all() as Array<{
      id: string;
      slug: string;
      title: string;
      kind: string;
      config_json: string;
      updated_at: string;
    }>;
    const boards: Array<Record<string, unknown>> = [];
    for (const row of boardRows) {
      let summary = '';
      try {
        const cfg = JSON.parse(row.config_json) as { summary?: unknown };
        if (typeof cfg.summary === 'string') summary = cfg.summary;
      } catch {
        summary = '';
      }
      if (row.title.toLowerCase().includes(qLower) || summary.toLowerCase().includes(qLower)) {
        boards.push({
          id: row.id,
          slug: row.slug,
          title: row.title,
          kind: row.kind,
          summary: summary.slice(0, 180),
          updated_at: row.updated_at,
          snippet: row.title.toLowerCase().includes(qLower) ? row.title : summary.slice(0, 160),
        });
        if (boards.length >= 15) break;
      }
    }

    const goalRows = deps.db
      .prepare(
        `SELECT id, kind, parent_id, title, subtitle, status, updated_at
       FROM goals
       WHERE title LIKE ? ESCAPE '\\' OR subtitle LIKE ? ESCAPE '\\' OR status LIKE ? ESCAPE '\\'
       ORDER BY updated_at DESC
       LIMIT 15`,
      )
      .all(escapedLike, escapedLike, escapedLike) as Array<{
      id: string;
      kind: string;
      parent_id: string | null;
      title: string;
      subtitle: string | null;
      status: string;
      updated_at: string;
    }>;
    const goals = goalRows.map((row) => ({
      ...row,
      snippet: row.subtitle ? `${row.title} · ${row.subtitle}` : row.title,
    }));

    const workspaceFiles: Array<{
      path: string;
      name: string;
      size: number;
      modified_at: string;
      mime_type: string;
      source: 'device';
      match_kind: 'name' | 'content';
      snippet: string;
    }> = [];
    const skipDirs = new Set([
      'vault',
      'data',
      'cache',
      'logs',
      'library',
      'library-revisions',
      'memory',
      '.snapshots',
      'quarantine',
      'node_modules',
      '.git',
      'dist',
      'bundles',
    ]);
    const contentTokens = q
      .toLowerCase()
      .split(/\s+/)
      .map((token) => token.trim())
      .filter((token) => token.length > 0 && /[\p{L}\p{N}]/u.test(token));
    let visitedEntries = 0;
    let contentReads = 0;
    const walk = (absDir: string, relDir: string, depth: number): void => {
      if (depth > 5 || visitedEntries > MAX_DEVICE_SCAN_ENTRIES || workspaceFiles.length >= 20) {
        return;
      }
      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (workspaceFiles.length >= 20 || visitedEntries > MAX_DEVICE_SCAN_ENTRIES) return;
        visitedEntries += 1;
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        if (ent.name.startsWith('.') || isBlockedFsPath(rel) || isSensitiveFsPath(rel)) continue;
        const abs = join(absDir, ent.name);
        if (ent.isSymbolicLink() || pathTraversesSymlink(workspaceDataDir, abs)) continue;
        if (ent.isDirectory()) {
          if (skipDirs.has(ent.name.toLowerCase())) continue;
          walk(abs, rel, depth + 1);
          continue;
        }
        if (!ent.isFile()) continue;
        const nameMatches = ent.name.toLowerCase().includes(qLower);
        if (!nameMatches) {
          if (contentReads >= MAX_DEVICE_READ_FILES || contentTokens.length === 0) continue;
          const mime = guessMimeType(ent.name);
          if (!isDeviceTextCandidate(rel, mime)) continue;
          try {
            const st = lstatSync(abs);
            if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_DEVICE_READ_BYTES) continue;
            contentReads += 1;
            const bytes = readFileSync(abs);
            if (!isLikelyDeviceText(bytes)) continue;
            const text = bytes.toString('utf8');
            const lower = text.toLowerCase();
            if (!contentTokens.some((token) => lower.includes(token))) continue;
            workspaceFiles.push({
              path: `/${rel}`,
              name: ent.name,
              size: st.size,
              modified_at: st.mtime.toISOString(),
              mime_type: mime,
              source: 'device',
              match_kind: 'content',
              snippet: makeSnippet(text, q),
            });
          } catch {
            // ignore transient/unreadable file
          }
          continue;
        }
        try {
          const st = lstatSync(abs);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          workspaceFiles.push({
            path: `/${rel}`,
            name: ent.name,
            size: st.size,
            modified_at: st.mtime.toISOString(),
            mime_type: guessMimeType(ent.name),
            source: 'device',
            match_kind: 'name',
            snippet: makeSnippet(`/${rel}`, q),
          });
        } catch {
          // ignore transient file
        }
      }
    };
    walk(workspaceDataDir, '', 0);

    return c.json({
      claims: claims.slice(0, 15),
      messages,
      library_items: libraryItems,
      boards,
      goals,
      workspace_files: workspaceFiles,
      workspace_documents: workspaceDocuments,
    });
  });
}
