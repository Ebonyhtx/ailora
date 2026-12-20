import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { guessMimeType, isBlockedFsPath } from '../library-fs.js';
import { type HonoEnv, type InteractionRouteDeps } from './shared.js';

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
      });
    }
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

    const cleanTokens = q
      .replace(/[^\p{L}\p{N}_]+/gu, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 6)
      .map((t) => `"${t}"`)
      .join(' OR ');

    const ftsMessages = cleanTokens
      ? (deps.db
          .prepare(
            `SELECT m.id, m.thread_id, m.role, m.content_json, m.created_at
           FROM messages_fts
           JOIN messages m ON m.id = messages_fts.message_id
           JOIN threads t ON t.id = m.thread_id AND t.kind <> 'workspace'
           WHERE messages_fts MATCH ?
             AND m.role IN ('user', 'ailora')
           LIMIT 15`,
          )
          .all(cleanTokens) as Array<{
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
    const makeSnippet = (raw: string): string => {
      let text = raw;
      try {
        const parsed = JSON.parse(raw) as { text?: unknown };
        if (typeof parsed.text === 'string') text = parsed.text;
      } catch {
        // fall back to raw JSON text
      }
      const compact = text.replace(/\s+/g, ' ').trim();
      if (!compact) return '';
      const idx = compact.toLowerCase().indexOf(qLower);
      if (idx < 0) return compact.slice(0, 160);
      const startIdx = Math.max(0, idx - 52);
      const endIdx = Math.min(compact.length, idx + q.length + 96);
      return `${startIdx > 0 ? '…' : ''}${compact.slice(startIdx, endIdx)}${endIdx < compact.length ? '…' : ''}`;
    };

    const messages = Array.from(msgMap.values())
      .slice(0, 15)
      .map((m) => {
        return {
          ...m,
          snippet: makeSnippet(m.content_json),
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
    const libraryItems = libraryRows.map((row) => ({
      ...row,
      snippet: row.title.toLowerCase().includes(qLower)
        ? row.title
        : (row.tags_json ?? '')
            .replace(/[[\]"']/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 160),
    }));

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
    }> = [];
    const skipDirs = new Set([
      'vault',
      'data',
      'cache',
      'logs',
      'library',
      'memory',
      '.snapshots',
      'quarantine',
      'node_modules',
      '.git',
      'dist',
    ]);
    let visitedEntries = 0;
    const walk = (absDir: string, relDir: string, depth: number): void => {
      if (depth > 5 || visitedEntries > 500 || workspaceFiles.length >= 20) return;
      let entries;
      try {
        entries = readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (workspaceFiles.length >= 20 || visitedEntries > 500) return;
        visitedEntries += 1;
        if (ent.name.startsWith('.') || isBlockedFsPath(ent.name)) continue;
        const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
        const abs = join(absDir, ent.name);
        if (ent.isDirectory()) {
          if (skipDirs.has(ent.name.toLowerCase())) continue;
          walk(abs, rel, depth + 1);
          continue;
        }
        if (!ent.isFile()) continue;
        if (!ent.name.toLowerCase().includes(qLower)) continue;
        try {
          const st = statSync(abs);
          workspaceFiles.push({
            path: `/${rel}`,
            name: ent.name,
            size: st.size,
            modified_at: st.mtime.toISOString(),
            mime_type: guessMimeType(ent.name),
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
    });
  });
}
