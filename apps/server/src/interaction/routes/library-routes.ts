import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { Hono } from 'hono';
import { z } from 'zod';
import { AiloraError, AppIconSpecSchema } from '@ailora/protocol';
import { validateMicroCardHtml } from '../../config/board-static.js';
import {
  appendEventLog,
  applySingleFileLibraryChange,
  archiveBoardLifecycle,
  createInitialLibraryRevision,
  deleteBoardWorkspaceResources,
  getLibraryItemRevision,
  isActiveWorkspaceRunConflict,
  isLibraryRevisionEligibleContent,
  isLibraryRevisionEligibleMetadata,
  listLibraryItemRevisions,
  parseJsonPreservingOverflow,
  purgeLibraryRevisionFiles,
  readCurrentLibraryItemBytes,
  readLibraryRevisionContent,
  restoreBoardLifecycle,
  serializeBoardWithAppKv,
  stringifyJsonPreservingOverflow,
  withImmediateTx,
  writeCurrentLibraryFileAtomic,
} from '../../db/index.js';
import {
  buildRangedFileResponse,
  buildRawFileSecurityHeaders,
  RAW_FILE_ISOLATION_CSP,
  resolveSafeDataPath,
  purgeUnreferencedLibraryPaths,
  resolveUploadExt,
} from '../library-fs.js';
import {
  extractOrLoadLibraryPoster,
  isVideoLibraryItem,
  purgeLibraryPosterCache,
} from '../../config/library-poster.js';
import { buildOfficeOrTextPreview, MAX_OFFICE_INPUT_BYTES } from '../office-preview.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

const LibraryBulkBodySchema = z
  .object({
    action: z.enum(['trash', 'restore', 'permanent_delete']),
    board_ids: z.array(z.string().min(1).max(128)).max(100).optional(),
    library_item_ids: z.array(z.string().min(1).max(128)).max(100).optional(),
  })
  .strict()
  .refine((val) => (val.board_ids?.length ?? 0) + (val.library_item_ids?.length ?? 0) > 0, {
    message: 'Select at least one Collection item or app',
  });

const LibraryItemIdParamSchema = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (value) => {
      if (value === '.' || value === '..') return false;
      if (value.includes('/') || value.includes(String.fromCharCode(92))) return false;
      if (value.includes(String.fromCharCode(0))) return false;
      for (const ch of value) {
        const code = ch.charCodeAt(0);
        if (code < 0x20 || code === 0x7f) return false;
      }
      return true;
    },
    { message: 'Invalid Collection item id' },
  );

const LibraryRevisionRevParamSchema = z.string().regex(/^[1-9]\d{0,8}$/, 'Invalid revision number');

function parseLibraryItemId(raw: string): string {
  const parsed = LibraryItemIdParamSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid Collection item id');
  }
  return parsed.data;
}

function parseLibraryRevisionRev(raw: string): number {
  const parsed = LibraryRevisionRevParamSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid revision number');
  }
  const rev = Number.parseInt(parsed.data, 10);
  if (!Number.isSafeInteger(rev) || rev < 1) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid revision number');
  }
  return rev;
}

interface LibraryRevisionRouteItem {
  readonly id: string;
  readonly mime_type: string;
  readonly storage_path: string;
  readonly bytes: number;
  readonly content_hash: string;
  readonly presentation_surface: string;
  readonly deleted_at: string | null;
}

function requireRevisionEligibleLibraryItem(
  db: InteractionRouteDeps['db'],
  dataDir: string,
  id: string,
): LibraryRevisionRouteItem {
  const item = db
    .prepare(
      `SELECT id, mime_type, storage_path, bytes, content_hash, presentation_surface, deleted_at
       FROM library_items WHERE id = ?`,
    )
    .get(id) as LibraryRevisionRouteItem | undefined;
  if (!item || item.deleted_at !== null) {
    throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);
  }
  if (item.presentation_surface === 'app_bundle') {
    throw new AiloraError(
      'ERR_VALIDATION',
      'App bundle items contain multiple files and do not have inline revision history',
      { httpStatus: 409 },
    );
  }
  if (!isLibraryRevisionEligibleMetadata(item.bytes, item.mime_type)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Collection item is not a text document eligible for inline revision history',
      { httpStatus: 409 },
    );
  }
  // Text-sniff legacy files as a second gate (for example an octet-stream upload with binary
  // bytes) while leaving a genuinely missing main file as a read-only/restorable history case.
  const currentBytes = readCurrentLibraryItemBytes(
    dataDir,
    item.storage_path,
    item.bytes,
    item.content_hash,
  );
  if (currentBytes !== null && !isLibraryRevisionEligibleContent(currentBytes, item.mime_type)) {
    throw new AiloraError(
      'ERR_VALIDATION',
      'Collection item is not a text document eligible for inline revision history',
      { httpStatus: 409 },
    );
  }
  return item;
}

function publicLibraryItem(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    id: raw['id'],
    source_run_id: raw['source_run_id'] ?? null,
    title: raw['title'],
    artifact_kind: raw['artifact_kind'],
    mime_type: raw['mime_type'],
    bytes: raw['bytes'],
    content_hash: raw['content_hash'],
    tags_json: raw['tags_json'],
    presentation_surface: raw['presentation_surface'],
    bundle_manifest_json: raw['bundle_manifest_json'],
    created_at: raw['created_at'],
  };
}

function publicLibraryRevision(
  revision: ReturnType<typeof getLibraryItemRevision> & object,
): Record<string, unknown> {
  return {
    item_id: revision.item_id,
    rev: revision.rev,
    title: revision.title,
    content_hash: revision.content_hash,
    bytes: revision.bytes,
    chars: revision.chars,
    lines: revision.lines,
    created_at: revision.created_at,
    summary: revision.summary,
    human_summary: revision.human_summary,
  };
}

export function registerLibraryRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const workspaceDataDir = deps.workspaceDataDir;
  app.post('/api/library/bulk', async (c) => {
    const body = await parseJsonRequest(c, LibraryBulkBodySchema);
    const nowIso = new Date().toISOString();
    const boardIds = Array.from(new Set(body.board_ids ?? []));
    const itemIds = Array.from(new Set(body.library_item_ids ?? []));
    const boardResults: Array<{ id: string; ok: boolean; error?: string }> = [];
    const itemResults: Array<{ id: string; ok: boolean; error?: string }> = [];
    const purgePaths = new Set<string>();
    const trashedLinkedLibIds = new Set<string>();
    const restoredLinkedLibIds = new Set<string>();
    const removedLinkedLibIds = new Set<string>();
    const purgedRevisionItemIds: string[] = [];

    withImmediateTx(deps.db, () => {
      if (body.action === 'trash') {
        for (const id of boardIds) {
          const row = deps.db
            .prepare('SELECT id, entry_library_item_id, deleted_at FROM boards WHERE id = ?')
            .get(id) as
            | { id: string; entry_library_item_id: string | null; deleted_at: string | null }
            | undefined;
          if (!row || row.deleted_at !== null) {
            boardResults.push({ id, ok: false, error: 'Board not found or already in Trash' });
            continue;
          }
          deps.db
            .prepare('UPDATE boards SET deleted_at = ?, updated_at = ? WHERE id = ?')
            .run(nowIso, nowIso, id);
          archiveBoardLifecycle(deps.db, { boardId: id, nowIso });
          const linkedRows = deps.db
            .prepare(
              `SELECT id FROM library_items
             WHERE deleted_at IS NULL AND (id = ? OR storage_path = ?)`,
            )
            .all(row.entry_library_item_id ?? '', `library/${id}.html`) as Array<{ id: string }>;
          for (const libRow of linkedRows) {
            trashedLinkedLibIds.add(libRow.id);
            deps.db
              .prepare(
                'UPDATE library_items SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL',
              )
              .run(nowIso, libRow.id);
            appendEventLog(deps.db, {
              eventType: 'library.updated',
              entityType: 'library_item',
              entityId: libRow.id,
              payload: { id: libRow.id },
              isTombstone: true,
              createdAt: nowIso,
            });
          }
          appendEventLog(deps.db, {
            eventType: 'board.updated',
            entityType: 'board',
            entityId: id,
            payload: { board_id: id, bulk: true },
            isTombstone: true,
            createdAt: nowIso,
          });
          boardResults.push({ id, ok: true });
        }
        for (const id of itemIds) {
          const row = deps.db
            .prepare('SELECT id, deleted_at FROM library_items WHERE id = ?')
            .get(id) as { id: string; deleted_at: string | null } | undefined;
          if (!row) {
            itemResults.push({ id, ok: false, error: 'Item not found or already in Trash' });
            continue;
          }
          if (row.deleted_at !== null) {
            if (trashedLinkedLibIds.has(id)) {
              itemResults.push({ id, ok: true });
            } else {
              itemResults.push({ id, ok: false, error: 'Item not found or already in Trash' });
            }
            continue;
          }
          deps.db
            .prepare('UPDATE library_items SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
            .run(nowIso, id);
          const linkedBoards = deps.db
            .prepare('SELECT id FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NULL')
            .all(id) as Array<{ id: string }>;
          for (const brd of linkedBoards) {
            deps.db
              .prepare('UPDATE boards SET deleted_at = ?, updated_at = ? WHERE id = ?')
              .run(nowIso, nowIso, brd.id);
            archiveBoardLifecycle(deps.db, { boardId: brd.id, nowIso });
            appendEventLog(deps.db, {
              eventType: 'board.updated',
              entityType: 'board',
              entityId: brd.id,
              payload: { board_id: brd.id, bulk: true },
              isTombstone: true,
              createdAt: nowIso,
            });
          }
          appendEventLog(deps.db, {
            eventType: 'library.updated',
            entityType: 'library_item',
            entityId: id,
            payload: { id, bulk: true },
            isTombstone: true,
            createdAt: nowIso,
          });
          itemResults.push({ id, ok: true });
        }
      } else if (body.action === 'restore') {
        for (const id of boardIds) {
          const row = deps.db
            .prepare('SELECT id, entry_library_item_id FROM boards WHERE id = ?')
            .get(id) as { id: string; entry_library_item_id: string | null } | undefined;
          if (!row) {
            boardResults.push({ id, ok: false, error: 'Board not found' });
            continue;
          }
          deps.db
            .prepare('UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE id = ?')
            .run(nowIso, id);
          restoreBoardLifecycle(deps.db, { boardId: id, nowIso });
          const linkedRows = deps.db
            .prepare(
              `SELECT id FROM library_items
             WHERE deleted_at IS NOT NULL AND (id = ? OR storage_path = ?)`,
            )
            .all(row.entry_library_item_id ?? '', `library/${id}.html`) as Array<{ id: string }>;
          for (const libRow of linkedRows) {
            restoredLinkedLibIds.add(libRow.id);
            deps.db
              .prepare('UPDATE library_items SET deleted_at = NULL WHERE id = ?')
              .run(libRow.id);
            appendEventLog(deps.db, {
              eventType: 'library.updated',
              entityType: 'library_item',
              entityId: libRow.id,
              payload: { id: libRow.id, restored: true },
              createdAt: nowIso,
            });
          }
          appendEventLog(deps.db, {
            eventType: 'board.updated',
            entityType: 'board',
            entityId: id,
            payload: { board_id: id, restored: true, bulk: true },
            createdAt: nowIso,
          });
          boardResults.push({ id, ok: true });
        }
        for (const id of itemIds) {
          const row = deps.db
            .prepare('SELECT id, deleted_at FROM library_items WHERE id = ?')
            .get(id) as { id: string; deleted_at: string | null } | undefined;
          if (!row) {
            itemResults.push({ id, ok: false, error: 'Item not found' });
            continue;
          }
          if (row.deleted_at === null && restoredLinkedLibIds.has(id)) {
            itemResults.push({ id, ok: true });
            continue;
          }
          deps.db.prepare('UPDATE library_items SET deleted_at = NULL WHERE id = ?').run(id);
          const linkedBoards = deps.db
            .prepare(
              'SELECT id FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NOT NULL',
            )
            .all(id) as Array<{ id: string }>;
          for (const brd of linkedBoards) {
            deps.db
              .prepare('UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE id = ?')
              .run(nowIso, brd.id);
            restoreBoardLifecycle(deps.db, { boardId: brd.id, nowIso });
            appendEventLog(deps.db, {
              eventType: 'board.updated',
              entityType: 'board',
              entityId: brd.id,
              payload: { board_id: brd.id, restored: true },
              createdAt: nowIso,
            });
          }
          appendEventLog(deps.db, {
            eventType: 'library.updated',
            entityType: 'library_item',
            entityId: id,
            payload: { id, restored: true },
            createdAt: nowIso,
          });
          itemResults.push({ id, ok: true });
        }
      } else {
        for (const id of boardIds) {
          const row = deps.db
            .prepare('SELECT id, entry_library_item_id FROM boards WHERE id = ?')
            .get(id) as { id: string; entry_library_item_id: string | null } | undefined;
          if (!row) {
            boardResults.push({ id, ok: false, error: 'Board not found' });
            continue;
          }
          const linkedRows = deps.db
            .prepare(
              `SELECT id, storage_path FROM library_items
             WHERE id = ? OR storage_path = ?`,
            )
            .all(row.entry_library_item_id ?? '', `library/${id}.html`) as Array<{
            id: string;
            storage_path: string;
          }>;
          deleteBoardWorkspaceResources(deps.db, {
            boardId: id,
            dataDir: workspaceDataDir,
            nowIso,
            actor: 'user',
          });
          deps.db.prepare('DELETE FROM boards WHERE id = ?').run(id);
          for (const libRow of linkedRows) {
            const del = deps.db.prepare('DELETE FROM library_items WHERE id = ?').run(libRow.id);
            if (del.changes > 0) {
              removedLinkedLibIds.add(libRow.id);
              purgedRevisionItemIds.push(libRow.id);
              if (libRow.storage_path) purgePaths.add(libRow.storage_path);
              appendEventLog(deps.db, {
                eventType: 'library.updated',
                entityType: 'library_item',
                entityId: libRow.id,
                payload: { id: libRow.id, permanent: true },
                isTombstone: true,
                createdAt: nowIso,
              });
            }
          }
          appendEventLog(deps.db, {
            eventType: 'board.updated',
            entityType: 'board',
            entityId: id,
            payload: { board_id: id, permanent: true },
            isTombstone: true,
            createdAt: nowIso,
          });
          boardResults.push({ id, ok: true });
        }
        for (const id of itemIds) {
          if (removedLinkedLibIds.has(id)) {
            itemResults.push({ id, ok: true });
            continue;
          }
          const existing = deps.db
            .prepare('SELECT id, storage_path FROM library_items WHERE id = ?')
            .get(id) as { id: string; storage_path: string } | undefined;
          if (!existing) {
            itemResults.push({ id, ok: false, error: 'Item not found' });
            continue;
          }
          const linkedBoards = deps.db
            .prepare('SELECT id FROM boards WHERE entry_library_item_id = ?')
            .all(id) as Array<{ id: string }>;
          for (const brd of linkedBoards) {
            deleteBoardWorkspaceResources(deps.db, {
              boardId: brd.id,
              dataDir: workspaceDataDir,
              nowIso,
              actor: 'user',
            });
            deps.db.prepare('DELETE FROM boards WHERE id = ?').run(brd.id);
          }
          for (const brd of linkedBoards) {
            appendEventLog(deps.db, {
              eventType: 'board.updated',
              entityType: 'board',
              entityId: brd.id,
              payload: { board_id: brd.id, permanent: true },
              isTombstone: true,
              createdAt: nowIso,
            });
          }
          deps.db.prepare('DELETE FROM library_items WHERE id = ?').run(id);
          purgedRevisionItemIds.push(id);
          if (existing.storage_path) purgePaths.add(existing.storage_path);
          appendEventLog(deps.db, {
            eventType: 'library.updated',
            entityType: 'library_item',
            entityId: id,
            payload: { id, permanent: true },
            isTombstone: true,
            createdAt: nowIso,
          });
          itemResults.push({ id, ok: true });
        }
      }
    });

    purgeUnreferencedLibraryPaths(deps.db, workspaceDataDir, purgePaths);
    purgeLibraryRevisionFiles(deps.db, workspaceDataDir, purgedRevisionItemIds);
    purgeLibraryPosterCache(workspaceDataDir, { itemIds: purgedRevisionItemIds });

    deps.wsHub.flushPendingEvents();
    const succeeded =
      boardResults.filter((r) => r.ok).length + itemResults.filter((r) => r.ok).length;
    const failed =
      boardResults.filter((r) => !r.ok).length + itemResults.filter((r) => !r.ok).length;
    return c.json({
      ok: failed === 0,
      action: body.action,
      succeeded,
      failed,
      boards: boardResults,
      library_items: itemResults,
    });
  });

  app.get('/api/library', (c) => {
    const rows = deps.db
      .prepare(
        'SELECT * FROM library_items WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 100',
      )
      .all();
    return c.json({ items: rows });
  });

  app.get('/api/library/trash', (c) => {
    const retentionDays = 30;
    const nowMs = Date.now();
    const retentionMs = retentionDays * 24 * 60 * 60 * 1000;

    const libRows = deps.db
      .prepare(
        'SELECT * FROM library_items WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 100',
      )
      .all() as Array<Record<string, unknown> & { id: string; deleted_at: string }>;
    const boardRows = deps.db
      .prepare(
        'SELECT * FROM boards WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 100',
      )
      .all() as Array<
      Record<string, unknown> & {
        id: string;
        deleted_at: string;
        entry_library_item_id: string | null;
      }
    >;

    const boardByLibId = new Map<string, (typeof boardRows)[number]>();
    for (const b of boardRows) {
      if (b.entry_library_item_id) boardByLibId.set(b.entry_library_item_id, b);
    }

    const withRetention = <T extends { deleted_at: string }>(row: T) => {
      const deletedMs = Date.parse(row.deleted_at) || nowMs;
      const expiresAtMs = deletedMs + retentionMs;
      const daysRemaining = Math.max(0, Math.ceil((expiresAtMs - nowMs) / (24 * 60 * 60 * 1000)));
      return {
        ...row,
        expires_at: new Date(expiresAtMs).toISOString(),
        days_remaining: daysRemaining,
      };
    };

    const linkedLibIds = new Set(
      boardRows.map((b) => b.entry_library_item_id).filter((id): id is string => Boolean(id)),
    );
    const items = libRows
      .filter((row) => !linkedLibIds.has(row.id) && !boardByLibId.has(row.id))
      .map(withRetention);
    const boards = boardRows.map(withRetention);

    return c.json({
      retention_days: retentionDays,
      total_count: items.length + boards.length,
      items,
      library_items: items,
      boards,
    });
  });

  app.post('/api/library/trash/empty', (c) => {
    const nowIso = new Date().toISOString();
    const purgePaths: string[] = [];
    const purgedRevisionItemIds: string[] = [];
    let purgedCount = 0;

    withImmediateTx(deps.db, () => {
      const libRows = deps.db
        .prepare('SELECT id, storage_path FROM library_items WHERE deleted_at IS NOT NULL')
        .all() as Array<{ id: string; storage_path: string }>;
      const boardRows = deps.db
        .prepare('SELECT id, entry_library_item_id FROM boards WHERE deleted_at IS NOT NULL')
        .all() as Array<{ id: string; entry_library_item_id: string | null }>;

      const deletedBoardIds: string[] = [];
      for (const br of boardRows) {
        try {
          deleteBoardWorkspaceResources(deps.db, {
            boardId: br.id,
            dataDir: workspaceDataDir,
            nowIso,
            actor: 'user',
          });
          deps.db.prepare('DELETE FROM boards WHERE id = ?').run(br.id);
          deletedBoardIds.push(br.id);
        } catch (error) {
          // A trashed App with an active workspace run stays until the run settles; any
          // unexpected failure must roll back instead of committing partial cleanup.
          if (!isActiveWorkspaceRunConflict(error)) throw error;
        }
      }
      const protectedLibIds = new Set<string>();
      const protectedStoragePaths = new Set<string>();
      const retainedBoards = deps.db
        .prepare('SELECT id, entry_library_item_id FROM boards WHERE deleted_at IS NOT NULL')
        .all() as Array<{ id: string; entry_library_item_id: string | null }>;
      for (const br of retainedBoards) {
        if (br.entry_library_item_id) protectedLibIds.add(br.entry_library_item_id);
        protectedStoragePaths.add(`library/${br.id}.html`);
      }
      const purgeableLibRows = libRows.filter(
        (lr) => !protectedLibIds.has(lr.id) && !protectedStoragePaths.has(lr.storage_path),
      );
      if (purgeableLibRows.length > 0) {
        const deleteLib = deps.db.prepare(
          'DELETE FROM library_items WHERE id = ? AND deleted_at IS NOT NULL',
        );
        for (const lr of purgeableLibRows) {
          deleteLib.run(lr.id);
          purgedRevisionItemIds.push(lr.id);
        }
      }

      for (const lr of purgeableLibRows) {
        if (lr.storage_path) purgePaths.push(lr.storage_path);
        appendEventLog(deps.db, {
          eventType: 'library.updated',
          entityType: 'library_item',
          entityId: lr.id,
          payload: { id: lr.id, purged: true },
          isTombstone: true,
          createdAt: nowIso,
        });
      }
      for (const br of boardRows) {
        if (!deletedBoardIds.includes(br.id)) continue;
        appendEventLog(deps.db, {
          eventType: 'board.updated',
          entityType: 'board',
          entityId: br.id,
          payload: { board_id: br.id, purged: true },
          isTombstone: true,
          createdAt: nowIso,
        });
      }
      purgedCount = purgeableLibRows.length + deletedBoardIds.length;
    });

    purgeUnreferencedLibraryPaths(deps.db, workspaceDataDir, purgePaths);
    purgeLibraryRevisionFiles(deps.db, workspaceDataDir, purgedRevisionItemIds);
    purgeLibraryPosterCache(workspaceDataDir, { itemIds: purgedRevisionItemIds });

    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, purged: purgedCount });
  });

  app.post('/api/library/upload', async (c) => {
    const contentType = c.req.header('content-type') ?? '';
    const maxBytes = 25 * 1024 * 1024;
    let title = '未命名文件';
    let mimeType = 'application/octet-stream';
    let uploadSource: 'chat' | 'library' = 'library';
    let bytes: Buffer;

    if (contentType.includes('multipart/form-data')) {
      const form = await c.req.formData();
      const fileEntry = form.get('file');
      if (!fileEntry || typeof fileEntry === 'string') {
        throw new AiloraError('ERR_VALIDATION', 'Missing uploaded file');
      }
      const suppliedTitle = form.get('title');
      title =
        (typeof suppliedTitle === 'string' && suppliedTitle.trim()) ||
        fileEntry.name ||
        '未命名文件';
      mimeType = fileEntry.type || 'application/octet-stream';
      const srcField = form.get('source');
      if (srcField === 'chat') uploadSource = 'chat';
      const ab = await fileEntry.arrayBuffer();
      if (ab.byteLength > maxBytes) {
        throw new AiloraError('ERR_VALIDATION', 'File exceeds 25 MB limit');
      }
      bytes = Buffer.from(ab);
    } else {
      const body = await parseJsonRequest(
        c,
        z
          .object({
            title: z.string().min(1).max(200),
            mime_type: z.string().min(1).max(120).default('text/markdown'),
            source: z.enum(['chat', 'library']).optional(),
            content_text: z.string().optional(),
            content_base64: z.string().optional(),
          })
          .strict(),
      );
      title = body.title.trim();
      mimeType = body.mime_type ?? 'application/octet-stream';
      if (body.source === 'chat') uploadSource = 'chat';
      if (body.content_base64 !== undefined) {
        bytes = Buffer.from(body.content_base64, 'base64');
      } else {
        bytes = Buffer.from(body.content_text ?? '', 'utf8');
      }
      if (bytes.byteLength > maxBytes) {
        throw new AiloraError('ERR_VALIDATION', 'File exceeds 25 MB limit');
      }
    }

    const id = `lib_${randomUUID()}`;
    const ext = resolveUploadExt(title, mimeType);
    const storagePath = `library/${id}${ext}`;
    const nowIso = new Date().toISOString();
    const contentHash = createHash('sha256').update(bytes).digest('hex');

    let artifactKind: 'markdown' | 'html_preview' | 'media' | 'file' = 'file';
    if (
      mimeType.startsWith('image/') ||
      mimeType.startsWith('video/') ||
      mimeType.startsWith('audio/')
    ) {
      artifactKind = 'media';
    } else if (mimeType.includes('markdown') || ext === '.md') {
      artifactKind = 'markdown';
    } else if (mimeType.includes('html') || ext === '.html') {
      artifactKind = 'html_preview';
    }

    const tags =
      uploadSource === 'chat'
        ? JSON.stringify(['chat_attachment', artifactKind])
        : JSON.stringify(['upload', artifactKind]);

    withImmediateTx(deps.db, () => {
      writeCurrentLibraryFileAtomic({
        db: deps.db,
        dataDir: workspaceDataDir,
        storagePath,
        bytes,
        previousBytes: null,
      });
      deps.db
        .prepare(
          `INSERT INTO library_items (
           id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at
         ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          title,
          artifactKind,
          mimeType,
          contentHash,
          storagePath,
          bytes.byteLength,
          tags,
          nowIso,
        );
      if (isLibraryRevisionEligibleContent(bytes, mimeType)) {
        createInitialLibraryRevision({
          db: deps.db,
          dataDir: workspaceDataDir,
          itemId: id,
          title,
          bytes,
          createdAt: nowIso,
        });
      }
      appendEventLog(deps.db, {
        eventType: 'library.updated',
        entityType: 'library_item',
        entityId: id,
        payload: { title, artifact_kind: artifactKind },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(deps.db.prepare('SELECT * FROM library_items WHERE id = ?').get(id), 201);
  });

  app.get('/api/library/:id/revisions', (c) => {
    const id = parseLibraryItemId(c.req.param('id'));
    requireRevisionEligibleLibraryItem(deps.db, workspaceDataDir, id);
    const revisions = listLibraryItemRevisions(deps.db, id).map((revision) =>
      publicLibraryRevision(revision),
    );
    return c.json({
      item_id: id,
      revisions,
      items: revisions,
      count: revisions.length,
      latest_rev: revisions[0] ? Number((revisions[0] as { rev: number }).rev) : 0,
    });
  });

  app.get('/api/library/:id/revisions/:rev', (c) => {
    const id = parseLibraryItemId(c.req.param('id'));
    const rev = parseLibraryRevisionRev(c.req.param('rev'));
    requireRevisionEligibleLibraryItem(deps.db, workspaceDataDir, id);
    const content = readLibraryRevisionContent(deps.db, workspaceDataDir, id, rev);
    return c.json({
      item_id: id,
      revision: {
        ...publicLibraryRevision(content.revision),
        content_text: content.text,
      },
    });
  });

  app.post('/api/library/:id/revisions/:rev/restore', async (c) => {
    const id = parseLibraryItemId(c.req.param('id'));
    const rev = parseLibraryRevisionRev(c.req.param('rev'));
    await parseJsonRequest(c, z.object({}).strict());
    requireRevisionEligibleLibraryItem(deps.db, workspaceDataDir, id);
    const target = readLibraryRevisionContent(deps.db, workspaceDataDir, id, rev);
    const nowIso = new Date().toISOString();
    const result = withImmediateTx(deps.db, () => {
      const applied = applySingleFileLibraryChange({
        db: deps.db,
        dataDir: workspaceDataDir,
        itemId: id,
        title: target.revision.title,
        bytes: target.data,
        nowIso,
        kind: 'restored',
        restoredFromRev: rev,
      });
      appendEventLog(deps.db, {
        eventType: 'library.updated',
        entityType: 'library_item',
        entityId: id,
        payload: {
          id,
          restored_from_rev: rev,
          revision_rev: applied.revision?.rev ?? null,
          changed: applied.changed,
        },
        createdAt: nowIso,
      });
      return applied;
    });
    if (result.changed) {
      purgeLibraryPosterCache(workspaceDataDir, { itemIds: [id] });
    }
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      changed: result.changed,
      unchanged: !result.changed,
      item: publicLibraryItem(result.item),
      revision: result.revision ? publicLibraryRevision(result.revision) : null,
      revision_count: result.revision_count,
    });
  });

  app.get('/api/library/:id/poster', async (c) => {
    const id = parseLibraryItemId(c.req.param('id'));
    const item = deps.db
      .prepare(
        'SELECT id, mime_type, storage_path, content_hash, presentation_surface FROM library_items WHERE id = ? AND deleted_at IS NULL',
      )
      .get(id) as
      | {
          id: string;
          mime_type: string;
          storage_path: string;
          content_hash: string;
          presentation_surface: string;
        }
      | undefined;
    if (!item) throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);
    if (
      item.presentation_surface === 'app_bundle' ||
      !isVideoLibraryItem(item.mime_type, item.storage_path)
    ) {
      return new Response(null, {
        status: 204,
        headers: {
          'cache-control': 'private, max-age=3600',
          'x-content-type-options': 'nosniff',
        },
      });
    }

    const poster = await extractOrLoadLibraryPoster({
      dataDir: workspaceDataDir,
      itemId: item.id,
      contentHash: item.content_hash,
      storagePath: item.storage_path,
      mimeType: item.mime_type,
    });
    if (poster.kind !== 'ok') {
      return new Response(null, {
        status: 204,
        headers: {
          'cache-control': 'private, max-age=300',
          'x-content-type-options': 'nosniff',
        },
      });
    }

    const versionParam = c.req.query('v')?.trim() ?? '';
    const hasMatchingVersion =
      versionParam.length > 0 &&
      item.content_hash.length > 0 &&
      (versionParam === item.content_hash ||
        (versionParam.length >= 12 && item.content_hash.startsWith(versionParam)));
    const posterCacheControl = hasMatchingVersion
      ? 'private, max-age=86400, immutable'
      : 'private, max-age=300';

    const ifNoneMatch = c.req.header('if-none-match');
    if (
      ifNoneMatch &&
      ifNoneMatch
        .split(',')
        .map((part) => part.trim())
        .some((tag) => tag === poster.etag || tag === `W/${poster.etag}` || tag === '*')
    ) {
      return new Response(null, {
        status: 304,
        headers: {
          etag: poster.etag,
          'cache-control': posterCacheControl,
          'x-content-type-options': 'nosniff',
        },
      });
    }

    return new Response(new Uint8Array(poster.bytes), {
      status: 200,
      headers: {
        'content-type': poster.mimeType,
        'content-length': String(poster.bytes.byteLength),
        etag: poster.etag,
        'cache-control': posterCacheControl,
        'content-security-policy': RAW_FILE_ISOLATION_CSP,
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
      },
    });
  });

  app.get('/api/library/:id/raw', (c) => {
    const id = c.req.param('id');
    const item = deps.db
      .prepare('SELECT * FROM library_items WHERE id = ? AND deleted_at IS NULL')
      .get(id) as
      | {
          id: string;
          mime_type: string;
          storage_path: string;
          source_run_id: string | null;
          presentation_surface?: string;
        }
      | undefined;
    if (!item) throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);
    if (item.presentation_surface === 'app_bundle') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'App bundle items contain multiple files; open the app preview instead of downloading a single raw file',
        { httpStatus: 409 },
      );
    }

    const forceDownload = c.req.query('download') === '1';
    const rawSecurityHeaders = buildRawFileSecurityHeaders(item.mime_type, {
      filename: item.storage_path.split('/').at(-1) ?? item.id,
      forceDownload,
    });
    const safe = resolveSafeDataPath(workspaceDataDir, item.storage_path);
    if (existsSync(safe.absPath) && statSync(safe.absPath).isFile()) {
      return buildRangedFileResponse(
        safe.absPath,
        item.mime_type,
        c.req.header('range'),
        rawSecurityHeaders,
      );
    }

    // Fallback for deliverables created by SOP runs where content lives in a board or assistant message
    const board = deps.db
      .prepare(
        'SELECT config_json FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NULL',
      )
      .get(id) as { config_json: string } | undefined;
    if (board) {
      try {
        const cfg = JSON.parse(board.config_json) as { html?: string };
        if (typeof cfg.html === 'string') {
          return new Response(cfg.html, {
            status: 200,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              ...buildRawFileSecurityHeaders('text/html', {
                filename: `${item.id}.html`,
                forceDownload: true,
              }),
            },
          });
        }
      } catch {
        // Ignore invalid config JSON
      }
    }

    if (item.source_run_id) {
      const msg = deps.db
        .prepare(
          "SELECT content_json FROM messages WHERE run_id = ? AND role = 'ailora' ORDER BY created_at DESC LIMIT 1",
        )
        .get(item.source_run_id) as { content_json: string } | undefined;
      if (msg) {
        try {
          const parsed = JSON.parse(msg.content_json) as { text?: string };
          if (parsed.text) {
            return new Response(parsed.text, {
              status: 200,
              headers: {
                'content-type': 'text/markdown; charset=utf-8',
                ...buildRawFileSecurityHeaders('text/markdown', {
                  filename: `${item.id}.md`,
                  forceDownload: true,
                }),
              },
            });
          }
        } catch {
          // Ignore invalid JSON
        }
      }
    }

    return new Response('', {
      status: 200,
      headers: {
        'content-type': item.mime_type || 'text/plain; charset=utf-8',
        ...rawSecurityHeaders,
      },
    });
  });

  app.get('/api/library/:id/preview', (c) => {
    const id = c.req.param('id');
    const item = deps.db
      .prepare(
        'SELECT id, title, mime_type, storage_path, presentation_surface FROM library_items WHERE id = ? AND deleted_at IS NULL',
      )
      .get(id) as
      | {
          id: string;
          title: string;
          mime_type: string;
          storage_path: string;
          presentation_surface: string;
        }
      | undefined;
    if (!item) throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);
    if (item.presentation_surface === 'app_bundle') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'App bundle items contain multiple files; open the app bundle preview instead',
        { httpStatus: 409 },
      );
    }

    const safe = resolveSafeDataPath(workspaceDataDir, item.storage_path);
    if (!existsSync(safe.absPath)) {
      return c.json({ kind: 'binary', mime_type: item.mime_type });
    }
    const st = lstatSync(safe.absPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_OFFICE_INPUT_BYTES) {
      return c.json({ kind: 'binary', mime_type: item.mime_type });
    }
    try {
      const bytes = readFileSync(safe.absPath);
      return c.json(
        buildOfficeOrTextPreview({
          title: item.title,
          mimeType: item.mime_type,
          bytes,
        }),
      );
    } catch {
      return c.json({ kind: 'binary', mime_type: item.mime_type });
    }
  });

  app.put('/api/library/:id', async (c) => {
    const id = parseLibraryItemId(c.req.param('id'));
    const body = await parseJsonRequest(
      c,
      z
        .object({
          title: z.string().min(1).max(200).optional(),
          content_text: z.string().max(4_000_000).optional(),
        })
        .strict(),
    );
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const existing = deps.db
        .prepare('SELECT * FROM library_items WHERE id = ? AND deleted_at IS NULL')
        .get(id) as
        | {
            id: string;
            title: string;
            storage_path: string;
            bytes: number;
            content_hash: string;
            presentation_surface: string;
          }
        | undefined;
      if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);
      if (existing.presentation_surface === 'app_bundle' && body.content_text !== undefined) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'App bundle items contain multiple files and cannot be edited as inline text',
          { httpStatus: 409 },
        );
      }
      const nextTitle = body.title?.trim() ?? existing.title;
      if (body.content_text !== undefined) {
        const result = applySingleFileLibraryChange({
          db: deps.db,
          dataDir: workspaceDataDir,
          itemId: id,
          title: nextTitle,
          bytes: Buffer.from(body.content_text, 'utf8'),
          nowIso,
          kind: 'updated',
        });
        appendEventLog(deps.db, {
          eventType: 'library.updated',
          entityType: 'library_item',
          entityId: id,
          payload: {
            id,
            ...(result.changed && result.revision ? { revision: result.revision.rev } : {}),
          },
          createdAt: nowIso,
        });
      } else {
        deps.db.prepare('UPDATE library_items SET title = ? WHERE id = ?').run(nextTitle, id);
        appendEventLog(deps.db, {
          eventType: 'library.updated',
          entityType: 'library_item',
          entityId: id,
          payload: { id },
          createdAt: nowIso,
        });
      }
    });
    if (body.content_text !== undefined) {
      purgeLibraryPosterCache(workspaceDataDir, { itemIds: [id] });
    }
    deps.wsHub.flushPendingEvents();
    return c.json(deps.db.prepare('SELECT * FROM library_items WHERE id = ?').get(id));
  });

  app.delete('/api/library/:id', (c) => {
    const id = c.req.param('id');
    const permanent = c.req.query('permanent') === 'true';
    const nowIso = new Date().toISOString();
    let purgePath: string | null = null;
    let purgeRevisions = false;
    withImmediateTx(deps.db, () => {
      const existing = deps.db
        .prepare('SELECT id, storage_path, deleted_at FROM library_items WHERE id = ?')
        .get(id) as { id: string; storage_path: string; deleted_at: string | null } | undefined;
      if (!existing || (!permanent && existing.deleted_at !== null)) {
        throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);
      }

      const linkedBoards = deps.db
        .prepare('SELECT id FROM boards WHERE entry_library_item_id = ?')
        .all(id) as Array<{ id: string }>;

      if (permanent) {
        purgePath = existing.storage_path;
        purgeRevisions = true;
        if (linkedBoards.length > 0) {
          for (const brd of linkedBoards) {
            deleteBoardWorkspaceResources(deps.db, {
              boardId: brd.id,
              dataDir: workspaceDataDir,
              nowIso,
              actor: 'user',
            });
            deps.db.prepare('DELETE FROM boards WHERE id = ?').run(brd.id);
          }
          for (const brd of linkedBoards) {
            appendEventLog(deps.db, {
              eventType: 'board.updated',
              entityType: 'board',
              entityId: brd.id,
              payload: { board_id: brd.id, permanent: true },
              isTombstone: true,
              createdAt: nowIso,
            });
          }
        }
        deps.db.prepare('DELETE FROM library_items WHERE id = ?').run(id);
      } else {
        deps.db
          .prepare('UPDATE library_items SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
          .run(nowIso, id);
        if (linkedBoards.length > 0) {
          deps.db
            .prepare(
              'UPDATE boards SET deleted_at = ?, updated_at = ? WHERE entry_library_item_id = ? AND deleted_at IS NULL',
            )
            .run(nowIso, nowIso, id);
          for (const brd of linkedBoards) {
            archiveBoardLifecycle(deps.db, { boardId: brd.id, nowIso });
            appendEventLog(deps.db, {
              eventType: 'board.updated',
              entityType: 'board',
              entityId: brd.id,
              payload: { board_id: brd.id },
              isTombstone: true,
              createdAt: nowIso,
            });
          }
        }
      }
      appendEventLog(deps.db, {
        eventType: 'library.updated',
        entityType: 'library_item',
        entityId: id,
        payload: { id, permanent },
        isTombstone: true,
        createdAt: nowIso,
      });
    });

    if (purgePath) {
      purgeUnreferencedLibraryPaths(deps.db, workspaceDataDir, [purgePath]);
    }
    if (purgeRevisions) {
      purgeLibraryRevisionFiles(deps.db, workspaceDataDir, [id]);
      purgeLibraryPosterCache(workspaceDataDir, { itemIds: [id] });
    }

    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, permanent, trashed: !permanent });
  });

  app.post('/api/library/:id/restore', (c) => {
    const id = c.req.param('id');
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const existing = deps.db.prepare('SELECT id FROM library_items WHERE id = ?').get(id) as
        { id: string } | undefined;
      if (!existing) {
        throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);
      }
      deps.db.prepare('UPDATE library_items SET deleted_at = NULL WHERE id = ?').run(id);

      const linkedBoards = deps.db
        .prepare('SELECT id FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NOT NULL')
        .all(id) as Array<{ id: string }>;
      if (linkedBoards.length > 0) {
        deps.db
          .prepare(
            'UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE entry_library_item_id = ? AND deleted_at IS NOT NULL',
          )
          .run(nowIso, id);
        for (const brd of linkedBoards) {
          restoreBoardLifecycle(deps.db, { boardId: brd.id, nowIso });
          appendEventLog(deps.db, {
            eventType: 'board.updated',
            entityType: 'board',
            entityId: brd.id,
            payload: { board_id: brd.id, restored: true },
            createdAt: nowIso,
          });
        }
      }

      appendEventLog(deps.db, {
        eventType: 'library.updated',
        entityType: 'library_item',
        entityId: id,
        payload: { id, restored: true },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      item: deps.db.prepare('SELECT * FROM library_items WHERE id = ?').get(id),
    });
  });

  app.post('/api/library/:id/promote-board', async (c) => {
    const body = await parseJsonRequest(
      c,
      z.object({ app_icon: AppIconSpecSchema.optional() }).strict(),
    );
    const id = c.req.param('id');
    const item = deps.db
      .prepare('SELECT * FROM library_items WHERE id = ? AND deleted_at IS NULL')
      .get(id) as
      | {
          id: string;
          title: string;
          artifact_kind: string;
          mime_type: string;
          storage_path: string;
          presentation_surface?: string;
        }
      | undefined;
    if (!item) throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);
    if (item.presentation_surface === 'app_bundle') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'App bundle items are already installed apps and cannot be promoted as micro-cards',
        { httpStatus: 409 },
      );
    }

    const isHtml =
      item.artifact_kind === 'html_preview' ||
      item.mime_type.includes('html') ||
      item.storage_path.toLowerCase().endsWith('.html');
    if (!isHtml) {
      throw new AiloraError('ERR_VALIDATION', 'Only HTML items can be pinned to the ribbon');
    }

    const nowIso = new Date().toISOString();
    const existingBoard = deps.db
      .prepare(
        'SELECT id, config_json FROM boards WHERE entry_library_item_id = ? AND deleted_at IS NULL',
      )
      .get(id) as { id: string; config_json: string } | undefined;

    if (existingBoard) {
      withImmediateTx(deps.db, () => {
        deps.db
          .prepare(
            'UPDATE boards SET pinned_to_rail = 1, archived_to_home_at = NULL, updated_at = ? WHERE id = ?',
          )
          .run(nowIso, existingBoard.id);
        if (body.app_icon !== undefined) {
          let nextCfg: Record<string, unknown> = {};
          const parsed = parseJsonPreservingOverflow(existingBoard.config_json || '{}');
          if (
            parsed.ok &&
            parsed.value &&
            typeof parsed.value === 'object' &&
            !Array.isArray(parsed.value)
          ) {
            nextCfg = parsed.value as Record<string, unknown>;
          }
          nextCfg['app_icon'] = body.app_icon;
          deps.db
            .prepare('UPDATE boards SET config_json = ?, updated_at = ? WHERE id = ?')
            .run(stringifyJsonPreservingOverflow(nextCfg), nowIso, existingBoard.id);
        }
        appendEventLog(deps.db, {
          eventType: 'board.updated',
          entityType: 'board',
          entityId: existingBoard.id,
          payload: { board_id: existingBoard.id, pinned_to_rail: true },
          createdAt: nowIso,
        });
      });
      deps.wsHub.flushPendingEvents();
      const promoted = deps.db
        .prepare('SELECT * FROM boards WHERE id = ?')
        .get(existingBoard.id) as { id: string; config_json: string } | undefined;
      if (!promoted) throw new AiloraError('ERR_NOT_FOUND', 'Promoted board not found');
      return c.json(serializeBoardWithAppKv(deps.db, workspaceDataDir, promoted));
    }

    const safe = resolveSafeDataPath(workspaceDataDir, item.storage_path);
    const rawHtml =
      existsSync(safe.absPath) && statSync(safe.absPath).isFile()
        ? readFileSync(safe.absPath, 'utf8')
        : '';
    const validation = validateMicroCardHtml(rawHtml);
    if (validation.errors.length > 0) {
      throw new AiloraError(
        'ERR_VALIDATION',
        `Invalid interactive HTML: ${validation.errors.join('; ')}`,
      );
    }
    const cleanedHtml = validation.cleanedHtml;

    const boardId = `brd_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const slug = `board-${boardId.slice(4)}`;
    const targetTitle = item.title.trim().slice(0, 60) || '桌面应用';
    const nextConfigJson = JSON.stringify({
      html: cleanedHtml,
      app_mode: 'interactive',
      ...(body.app_icon !== undefined ? { app_icon: body.app_icon } : {}),
    });

    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO boards (
           id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id, config_json, created_at, updated_at
         ) VALUES (?, ?, ?, 'layout-grid', 'html_app', 1, 0, ?, ?, ?, ?)`,
        )
        .run(boardId, slug, targetTitle, item.id, nextConfigJson, nowIso, nowIso);
      appendEventLog(deps.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: boardId,
        payload: { board_id: boardId, slug, title: targetTitle },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    const created = deps.db.prepare('SELECT * FROM boards WHERE id = ?').get(boardId) as
      { id: string; config_json: string } | undefined;
    if (!created) throw new AiloraError('ERR_NOT_FOUND', 'Promoted board not found');
    return c.json(serializeBoardWithAppKv(deps.db, workspaceDataDir, created), 201);
  });
}
