import { Hono } from 'hono';
import { z } from 'zod';
import {
  AiloraError,
  AppDeclaredActionsSchema,
  AppIconSpecSchema,
  BoardManifestSchema,
} from '@ailora/protocol';
import {
  appendEventLog,
  archiveBoardLifecycle,
  deleteBoardWorkspaceResources,
  parseJsonPreservingOverflow,
  replaceAppKvState,
  restoreBoardLifecycle,
  serializeBoardWithAppKv,
  stringifyJsonPreservingOverflow,
  withImmediateTx,
  purgeLibraryRevisionFiles,
} from '../../db/index.js';
import { syncBoardActionRoutines } from '../../orchestrator/index.js';
import { purgeUnreferencedLibraryPaths } from '../library-fs.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

const BoardCreateSchema = BoardManifestSchema.extend({
  sort_order: z.number().int().optional(),
  actions: AppDeclaredActionsSchema.optional(),
});

const BoardPatchSchema = z
  .object({
    title: z.string().min(1).max(48).optional(),
    icon: z.string().min(1).max(32).optional(),
    app_icon: AppIconSpecSchema.nullable().optional(),
    pinned_to_rail: z.boolean().optional(),
    sort_order: z.number().int().optional(),
    archived_to_home_at: z.string().datetime({ offset: true }).nullable().optional(),
    state: z.record(z.unknown()).optional(),
    state_replace: z.boolean().optional(),
    delete_keys: z.array(z.string().min(1).max(200)).max(100).optional(),
    actions: AppDeclaredActionsSchema.optional(),
  })
  .strict();

export function registerBoardsRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const workspaceDataDir = deps.workspaceDataDir;
  app.get('/api/boards', (c) => {
    const rows = deps.db
      .prepare(
        'SELECT * FROM boards WHERE deleted_at IS NULL ORDER BY pinned_to_rail DESC, sort_order ASC, created_at ASC',
      )
      .all() as Array<{ id: string; config_json: string }>;
    return c.json({
      items: rows.map((row) => serializeBoardWithAppKv(deps.db, workspaceDataDir, row)),
    });
  });

  app.post('/api/boards', async (c) => {
    const body = await parseJsonRequest(c, BoardCreateSchema);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO boards (
           id, slug, title, icon, kind, pinned_to_rail, sort_order, config_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          body.id,
          body.slug,
          body.title,
          body.icon,
          body.kind,
          body.pinned_to_rail ? 1 : 0,
          body.sort_order ?? 0,
          JSON.stringify({
            ...(body.actions && body.actions.length > 0 ? { actions: body.actions } : {}),
            ...(body.app_icon !== undefined ? { app_icon: body.app_icon } : {}),
          }),
          nowIso,
          nowIso,
        );
      if (body.actions && body.actions.length > 0) {
        syncBoardActionRoutines(deps.db, {
          boardId: body.id,
          boardTitle: body.title,
          actions: body.actions,
          nowMs: Date.parse(nowIso),
        });
      }
      appendEventLog(deps.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: body.id,
        payload: { board_id: body.id, slug: body.slug, title: body.title },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(
      serializeBoardWithAppKv(
        deps.db,
        workspaceDataDir,
        deps.db.prepare('SELECT * FROM boards WHERE id = ?').get(body.id) as {
          id: string;
          config_json: string;
        },
      ),
      201,
    );
  });

  app.patch('/api/boards/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, BoardPatchSchema);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const row = deps.db
        .prepare(
          'SELECT id, title, entry_library_item_id, config_json FROM boards WHERE id = ? AND deleted_at IS NULL',
        )
        .get(id) as
        | {
            id: string;
            title: string;
            entry_library_item_id: string | null;
            config_json: string;
          }
        | undefined;
      if (!row) throw new AiloraError('ERR_NOT_FOUND', `Board "${id}" not found`);
      if (body.title !== undefined) {
        deps.db
          .prepare('UPDATE boards SET title = ?, updated_at = ? WHERE id = ?')
          .run(body.title, nowIso, id);
        if (row.entry_library_item_id) {
          const libRes = deps.db
            .prepare('UPDATE library_items SET title = ? WHERE id = ? AND deleted_at IS NULL')
            .run(body.title, row.entry_library_item_id);
          if (libRes.changes > 0) {
            appendEventLog(deps.db, {
              eventType: 'library.updated',
              entityType: 'library_item',
              entityId: row.entry_library_item_id,
              payload: { id: row.entry_library_item_id, title: body.title },
              createdAt: nowIso,
            });
          }
        }
      }
      if (body.icon !== undefined) {
        deps.db
          .prepare('UPDATE boards SET icon = ?, updated_at = ? WHERE id = ?')
          .run(body.icon, nowIso, id);
      }
      if (body.pinned_to_rail !== undefined) {
        deps.db
          .prepare('UPDATE boards SET pinned_to_rail = ?, updated_at = ? WHERE id = ?')
          .run(body.pinned_to_rail ? 1 : 0, nowIso, id);
      }
      if (body.sort_order !== undefined) {
        deps.db
          .prepare('UPDATE boards SET sort_order = ?, updated_at = ? WHERE id = ?')
          .run(body.sort_order, nowIso, id);
      }
      if (body.archived_to_home_at !== undefined) {
        deps.db
          .prepare('UPDATE boards SET archived_to_home_at = ?, updated_at = ? WHERE id = ?')
          .run(body.archived_to_home_at, nowIso, id);
      }
      if (
        body.state !== undefined ||
        body.state_replace !== undefined ||
        (body.delete_keys !== undefined && body.delete_keys.length > 0)
      ) {
        replaceAppKvState(deps.db, workspaceDataDir, {
          ownerKind: 'board',
          ownerId: id,
          state: body.state ?? {},
          replace: body.state_replace === true,
          ...(body.delete_keys ? { deleteKeys: body.delete_keys } : {}),
          nowIso,
          nowMs: Date.parse(nowIso),
        });
      }
      if (body.actions !== undefined || body.app_icon !== undefined) {
        let prevCfg: Record<string, unknown> = {};
        const parsed = parseJsonPreservingOverflow(row.config_json);
        if (
          parsed.ok &&
          parsed.value &&
          typeof parsed.value === 'object' &&
          !Array.isArray(parsed.value)
        ) {
          prevCfg = parsed.value as Record<string, unknown>;
        }
        if (body.actions !== undefined) {
          if (body.actions.length > 0) prevCfg['actions'] = body.actions;
          else delete prevCfg['actions'];
        }
        if (body.app_icon !== undefined) {
          if (body.app_icon === null) delete prevCfg['app_icon'];
          else prevCfg['app_icon'] = body.app_icon;
        }
        deps.db
          .prepare('UPDATE boards SET config_json = ?, updated_at = ? WHERE id = ?')
          .run(stringifyJsonPreservingOverflow(prevCfg), nowIso, id);
        if (body.actions !== undefined) {
          syncBoardActionRoutines(deps.db, {
            boardId: id,
            boardTitle: body.title ?? row.title,
            actions: body.actions,
            nowMs: Date.parse(nowIso),
          });
        }
      }
      appendEventLog(deps.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: id,
        payload: { board_id: id },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(
      serializeBoardWithAppKv(
        deps.db,
        workspaceDataDir,
        deps.db.prepare('SELECT * FROM boards WHERE id = ?').get(id) as {
          id: string;
          config_json: string;
        },
      ),
    );
  });

  app.post('/api/boards/reorder', async (c) => {
    const body = await parseJsonRequest(
      c,
      z.object({ ordered_ids: z.array(z.string().min(1)).max(100) }).strict(),
    );
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      body.ordered_ids.forEach((boardId, idx) => {
        deps.db
          .prepare('UPDATE boards SET sort_order = ?, updated_at = ? WHERE id = ?')
          .run(idx, nowIso, boardId);
      });
      appendEventLog(deps.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: 'reorder',
        payload: { ordered_ids: body.ordered_ids },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    const rows = deps.db
      .prepare(
        'SELECT * FROM boards WHERE deleted_at IS NULL ORDER BY pinned_to_rail DESC, sort_order ASC, created_at ASC',
      )
      .all() as Array<{ id: string; config_json: string }>;
    return c.json({
      items: rows.map((row) => serializeBoardWithAppKv(deps.db, workspaceDataDir, row)),
    });
  });

  app.delete('/api/boards/:id', (c) => {
    const id = c.req.param('id');
    const permanent = c.req.query('permanent') === 'true';
    const nowIso = new Date().toISOString();
    let entryLibId: string | null = null;
    const deletedLibIds: string[] = [];
    const purgePaths: string[] = [];

    withImmediateTx(deps.db, () => {
      const row = deps.db
        .prepare('SELECT id, entry_library_item_id, deleted_at FROM boards WHERE id = ?')
        .get(id) as
        { id: string; entry_library_item_id: string | null; deleted_at: string | null } | undefined;
      if (!row || (!permanent && row.deleted_at !== null)) {
        throw new AiloraError('ERR_NOT_FOUND', `Board "${id}" not found`);
      }
      entryLibId = row.entry_library_item_id;

      const boardHtmlPath = `library/${id}.html`;
      const linkedRows = deps.db
        .prepare(
          `SELECT id, storage_path FROM library_items
         WHERE id = ? OR storage_path = ?`,
        )
        .all(row.entry_library_item_id ?? '', boardHtmlPath) as Array<{
        id: string;
        storage_path: string;
      }>;

      if (permanent) {
        deleteBoardWorkspaceResources(deps.db, {
          boardId: id,
          dataDir: workspaceDataDir,
          nowIso,
          actor: c.get('session')?.deviceId ?? 'user',
        });
        deps.db.prepare('DELETE FROM boards WHERE id = ?').run(id);
        for (const libRow of linkedRows) {
          const libDel = deps.db.prepare('DELETE FROM library_items WHERE id = ?').run(libRow.id);
          if (libDel.changes > 0) {
            deletedLibIds.push(libRow.id);
            if (libRow.storage_path) purgePaths.push(libRow.storage_path);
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
      } else {
        deps.db
          .prepare('UPDATE boards SET deleted_at = ?, updated_at = ? WHERE id = ?')
          .run(nowIso, nowIso, id);
        archiveBoardLifecycle(deps.db, { boardId: id, nowIso });
        for (const libRow of linkedRows) {
          const libDel = deps.db
            .prepare('UPDATE library_items SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
            .run(nowIso, libRow.id);
          if (libDel.changes > 0) {
            deletedLibIds.push(libRow.id);
            appendEventLog(deps.db, {
              eventType: 'library.updated',
              entityType: 'library_item',
              entityId: libRow.id,
              payload: { id: libRow.id },
              isTombstone: true,
              createdAt: nowIso,
            });
          }
        }
      }

      appendEventLog(deps.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: id,
        payload: { board_id: id, permanent },
        isTombstone: true,
        createdAt: nowIso,
      });
    });

    purgeUnreferencedLibraryPaths(deps.db, workspaceDataDir, purgePaths);
    purgeLibraryRevisionFiles(deps.db, workspaceDataDir, deletedLibIds);

    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      permanent,
      trashed: !permanent,
      deleted_library_item_id: entryLibId,
      deleted_library_item_ids: deletedLibIds,
    });
  });

  app.post('/api/boards/:id/restore', (c) => {
    const id = c.req.param('id');
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const row = deps.db
        .prepare('SELECT id, entry_library_item_id, deleted_at FROM boards WHERE id = ?')
        .get(id) as
        { id: string; entry_library_item_id: string | null; deleted_at: string | null } | undefined;
      if (!row) throw new AiloraError('ERR_NOT_FOUND', `Board "${id}" not found`);

      // Restoring must not re-pin an app the user had already unpinned before deleting it.
      // Soft delete keeps pinned_to_rail untouched; the ribbon query hides trashed boards.
      deps.db
        .prepare('UPDATE boards SET deleted_at = NULL, updated_at = ? WHERE id = ?')
        .run(nowIso, id);
      restoreBoardLifecycle(deps.db, { boardId: id, nowIso });

      const boardHtmlPath = `library/${id}.html`;
      const linkedRows = deps.db
        .prepare(
          `SELECT id FROM library_items
         WHERE deleted_at IS NOT NULL AND (id = ? OR storage_path = ?)`,
        )
        .all(row.entry_library_item_id ?? '', boardHtmlPath) as Array<{ id: string }>;
      for (const libRow of linkedRows) {
        deps.db.prepare('UPDATE library_items SET deleted_at = NULL WHERE id = ?').run(libRow.id);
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
        payload: { board_id: id, restored: true },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      board: serializeBoardWithAppKv(
        deps.db,
        workspaceDataDir,
        deps.db.prepare('SELECT * FROM boards WHERE id = ?').get(id) as {
          id: string;
          config_json: string;
        },
      ),
    });
  });
}
