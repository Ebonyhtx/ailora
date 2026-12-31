import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  AiloraError,
  APP_KV_HTTP_MAX_VALUE_CHARS,
  GOAL_WORKSPACE_HTTP_MAX_FILE_CHARS,
} from '@ailora/protocol';
import {
  appendEventLog,
  commitGoalChanges,
  createInitialLibraryRevision,
  deleteAppKv,
  diffGoalWorkspace,
  ensureGoalWorkspace,
  ensureWorkspaceThread,
  getAppKv,
  getGoalWorkspaceManagedReadme,
  getGoalWorkspaceSnapshot,
  isLibraryRevisionEligibleContent,
  listAppKv,
  listGoalWorkspaceFiles,
  listGoalWorkspaceRevisions,
  putAppKv,
  readGoalWorkspaceFile,
  rollbackGoalWorkspace,
  withImmediateTx,
  writeCurrentLibraryFileAtomic,
} from '../../db/index.js';
import { projectGoalWorkspaceToSharedDir } from '../../config/shared-workspace.js';
import { prepareBoardActionTrigger, RoutineScheduler } from '../../orchestrator/index.js';
import { buildRawFileSecurityHeaders, guessMimeType, resolveUploadExt } from '../library-fs.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

const AppKvPutSchema = z
  .object({
    value: z.unknown().optional(),
    value_json: z.string().min(1).max(APP_KV_HTTP_MAX_VALUE_CHARS).optional(),
    data_class: z.enum(['user_data', 'telemetry_snapshot', 'cache']).optional(),
    expected_version: z.number().int().min(0).optional(),
  })
  .strict()
  .refine((body) => body.value !== undefined || body.value_json !== undefined, {
    message: 'Provide value or value_json',
  });

const GoalCommitSchema = z
  .object({
    base_rev: z.number().int().min(0),
    message_md: z.string().max(4000).optional(),
    idempotency_key: z.string().min(1).max(128).optional(),
    changes: z
      .array(
        z
          .object({
            path: z.string().min(1).max(400),
            op: z.enum(['write', 'delete']).default('write'),
            content: z.string().max(GOAL_WORKSPACE_HTTP_MAX_FILE_CHARS).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(128),
  })
  .strict();

function loadLatestGoalWorkspaceConflict(
  db: InteractionRouteDeps['db'],
  goalId: string,
): {
  readonly base_rev: number;
  readonly head_rev: number;
  readonly attempted_paths: readonly string[];
  readonly diff_entries: number;
  readonly created_at: string;
} | null {
  const row = db
    .prepare(
      `SELECT payload_json, created_at FROM event_log
       WHERE entity_type = 'goal' AND entity_id = ? AND event_type = 'goal.updated'
         AND json_valid(payload_json) = 1
         AND json_extract(payload_json, '$.goal_workspace_conflict') = 1
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(goalId) as { payload_json: string; created_at: string } | undefined;
  if (!row) return null;
  try {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    const baseRev = payload['base_rev'];
    const headRev = payload['head_rev'];
    if (typeof baseRev !== 'number' || typeof headRev !== 'number') return null;
    const attemptedPaths = Array.isArray(payload['attempted_paths'])
      ? payload['attempted_paths'].filter((path): path is string => typeof path === 'string')
      : [];
    const diffEntries = typeof payload['diff_entries'] === 'number' ? payload['diff_entries'] : 0;
    return {
      base_rev: baseRev,
      head_rev: headRev,
      attempted_paths: attemptedPaths,
      diff_entries: diffEntries,
      created_at: row.created_at,
    };
  } catch {
    return null;
  }
}

function kvConflictResponse(
  record: {
    readonly version: number;
    readonly updated_at: string;
    readonly data_class: string;
    readonly bytes: number;
  } | null,
): {
  readonly ok: false;
  readonly code: 'app_kv_conflict';
  readonly error: 'app_kv_conflict';
  readonly current: typeof record;
} {
  return { ok: false, code: 'app_kv_conflict', error: 'app_kv_conflict', current: record };
}

export function registerWorkspaceRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const dataDir = deps.workspaceDataDir;
  const registerOwnerKv = (ownerKind: 'board' | 'goal') => {
    const base = ownerKind === 'board' ? '/api/boards/:id/kv' : '/api/goals/:id/kv';
    const ensureOwner = (ownerId: string): void => {
      if (ownerKind === 'board') {
        const row = deps.db
          .prepare('SELECT id FROM boards WHERE id = ? AND deleted_at IS NULL')
          .get(ownerId);
        if (!row) throw new AiloraError('ERR_NOT_FOUND', `Board "${ownerId}" not found`);
      } else {
        const row = deps.db.prepare('SELECT id FROM goals WHERE id = ?').get(ownerId);
        if (!row) throw new AiloraError('ERR_NOT_FOUND', `Goal "${ownerId}" not found`);
      }
    };
    app.get(base, (c) => {
      const ownerId = c.req.param('id');
      ensureOwner(ownerId);
      const dataClassRaw = c.req.query('data_class');
      const dataClass =
        dataClassRaw === 'user_data' ||
        dataClassRaw === 'telemetry_snapshot' ||
        dataClassRaw === 'cache'
          ? dataClassRaw
          : undefined;
      const items = listAppKv(deps.db, dataDir, ownerKind, ownerId, dataClass ? { dataClass } : {});
      return c.json({ owner_kind: ownerKind, owner_id: ownerId, items });
    });
    app.get(`${base}/:key`, (c) => {
      const ownerId = c.req.param('id');
      ensureOwner(ownerId);
      const item = getAppKv(deps.db, dataDir, ownerKind, ownerId, c.req.param('key'));
      if (!item) throw new AiloraError('ERR_NOT_FOUND', 'app_kv key not found');
      return c.json({ item });
    });
    app.put(`${base}/:key`, async (c) => {
      const ownerId = c.req.param('id');
      ensureOwner(ownerId);
      const key = c.req.param('key');
      const body = await parseJsonRequest(c, AppKvPutSchema);
      const result = putAppKv(deps.db, dataDir, {
        ownerKind,
        ownerId,
        key,
        ...(body.value !== undefined ? { value: body.value } : {}),
        ...(body.value_json !== undefined ? { valueJson: body.value_json } : {}),
        ...(body.data_class !== undefined ? { dataClass: body.data_class } : {}),
        ...(body.expected_version !== undefined ? { expectedVersion: body.expected_version } : {}),
      });
      if (!result.ok) {
        // A disk/burst guard may have emitted the one-time main-thread notice inside the tx.
        deps.wsHub.flushPendingEvents();
        return c.json(kvConflictResponse(result.current), 409);
      }
      deps.wsHub.flushPendingEvents();
      return c.json(
        { ok: true, item: result.record, created: result.created },
        result.created ? 201 : 200,
      );
    });
    app.delete(`${base}/:key`, (c) => {
      const ownerId = c.req.param('id');
      ensureOwner(ownerId);
      const expectedRaw = c.req.query('expected_version');
      let expectedVersion: number | undefined;
      if (expectedRaw !== undefined) {
        if (!/^\d+$/.test(expectedRaw)) {
          throw new AiloraError('ERR_VALIDATION', 'Invalid expected_version query parameter');
        }
        const parsedExpected = Number.parseInt(expectedRaw, 10);
        if (!Number.isSafeInteger(parsedExpected)) {
          throw new AiloraError('ERR_VALIDATION', 'Invalid expected_version query parameter');
        }
        expectedVersion = parsedExpected;
      }
      const result = deleteAppKv(deps.db, {
        ownerKind,
        ownerId,
        key: c.req.param('key'),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      if (result.conflict) {
        const current = getAppKv(deps.db, dataDir, ownerKind, ownerId, c.req.param('key'));
        return c.json(
          kvConflictResponse(
            current
              ? {
                  version: current.version,
                  updated_at: current.updated_at,
                  data_class: current.data_class,
                  bytes: current.bytes,
                }
              : null,
          ),
          409,
        );
      }
      deps.wsHub.flushPendingEvents();
      return c.json({ ok: true, deleted: result.deleted });
    });
  };

  registerOwnerKv('board');
  registerOwnerKv('goal');

  app.post('/api/boards/:id/actions/:actionId', (c) => {
    const boardId = c.req.param('id');
    const actionId = c.req.param('actionId');
    const { action, routine } = prepareBoardActionTrigger(deps.db, { boardId, actionId });
    const scheduler = deps.scheduler ?? new RoutineScheduler(deps.db, deps.runStore);
    const run = scheduler.triggerRoutineNow(routine.id, { threadId: routine.thread_id });
    deps.wsHub.flushPendingEvents();
    return c.json(
      {
        ok: true,
        action_id: action.id,
        routine_id: routine.id,
        run,
      },
      201,
    );
  });

  app.post('/api/boards/:id/workspace/ensure', (c) => {
    const boardId = c.req.param('id');
    const board = deps.db
      .prepare('SELECT id FROM boards WHERE id = ? AND deleted_at IS NULL')
      .get(boardId);
    if (!board) throw new AiloraError('ERR_NOT_FOUND', `Board "${boardId}" not found`);
    const nowIso = new Date().toISOString();
    const thread = withImmediateTx(deps.db, () =>
      ensureWorkspaceThread(deps.db, { ownerKind: 'board', ownerId: boardId, nowIso }),
    );
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      board_id: boardId,
      workspace_thread_id: thread.threadId,
      created: thread.created,
    });
  });

  app.get('/api/goals/:id/workspace', (c) => {
    const goalId = c.req.param('id');
    const snapshot = getGoalWorkspaceSnapshot(deps.db, goalId);
    return c.json({
      ...snapshot,
      revisions: listGoalWorkspaceRevisions(deps.db, goalId),
      managed_readme: getGoalWorkspaceManagedReadme(deps.db, goalId),
      latest_conflict: loadLatestGoalWorkspaceConflict(deps.db, goalId),
    });
  });

  app.post('/api/goals/:id/workspace/ensure', (c) => {
    const nowIso = new Date().toISOString();
    const snapshot = withImmediateTx(deps.db, () =>
      ensureGoalWorkspace(deps.db, { goalId: c.req.param('id'), nowIso }),
    );
    try {
      projectGoalWorkspaceToSharedDir(deps.db, dataDir, { goalId: snapshot.goal_id });
    } catch {
      // Projection refresh is best-effort; CAS tables remain authoritative.
    }
    deps.wsHub.flushPendingEvents();
    return c.json({
      ...snapshot,
      revisions: listGoalWorkspaceRevisions(deps.db, snapshot.goal_id),
      managed_readme: getGoalWorkspaceManagedReadme(deps.db, snapshot.goal_id),
      latest_conflict: loadLatestGoalWorkspaceConflict(deps.db, snapshot.goal_id),
    });
  });

  app.get('/api/goals/:id/workspace/revisions', (c) => {
    const goalId = c.req.param('id');
    const goal = deps.db.prepare('SELECT id FROM goals WHERE id = ?').get(goalId);
    if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${goalId}" not found`);
    return c.json({ items: listGoalWorkspaceRevisions(deps.db, goalId) });
  });

  const parseRevQuery = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined) return fallback;
    if (!/^\d+$/.test(raw)) throw new AiloraError('ERR_VALIDATION', 'Invalid revision parameter');
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(parsed)) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid revision parameter');
    }
    return parsed;
  };
  const parseOptionalRevQuery = (raw: string | undefined): number | undefined =>
    raw === undefined ? undefined : parseRevQuery(raw, 0);

  app.get('/api/goals/:id/workspace/files', (c) => {
    const goalId = c.req.param('id');
    const goal = deps.db.prepare('SELECT id FROM goals WHERE id = ?').get(goalId);
    if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${goalId}" not found`);
    const rev = parseOptionalRevQuery(c.req.query('rev'));
    const snapshot = getGoalWorkspaceSnapshot(deps.db, goalId);
    const targetRev = rev ?? snapshot.head_rev;
    const files = listGoalWorkspaceFiles(deps.db, goalId, targetRev).map((file) => ({
      ...file,
      download_url: `/api/goals/${encodeURIComponent(goalId)}/workspace/file?path=${encodeURIComponent(file.path)}&rev=${targetRev}&download=1`,
    }));
    return c.json({ goal_id: goalId, rev: targetRev, head_rev: snapshot.head_rev, files });
  });

  app.post('/api/goals/:id/workspace/commit', async (c) => {
    const goalId = c.req.param('id');
    const body = await parseJsonRequest(c, GoalCommitSchema);
    const result = commitGoalChanges(deps.db, dataDir, {
      goalId,
      baseRev: body.base_rev,
      changes: body.changes.map((change) => ({
        path: change.path,
        op: change.op,
        ...(change.content !== undefined ? { content: change.content } : {}),
      })),
      ...(body.message_md !== undefined ? { messageMd: body.message_md } : {}),
      ...(body.idempotency_key !== undefined ? { idempotencyKey: body.idempotency_key } : {}),
      actor: c.get('session')?.deviceId ?? 'user',
    });
    if (result.ok) {
      try {
        projectGoalWorkspaceToSharedDir(deps.db, dataDir, { goalId });
      } catch {
        // Projection refresh is best-effort; CAS commit already succeeded.
      }
    }
    deps.wsHub.flushPendingEvents();
    return c.json(result, result.ok ? 200 : 409);
  });

  app.post('/api/goals/:id/workspace/rollback', async (c) => {
    const goalId = c.req.param('id');
    const body = await parseJsonRequest(c, z.object({ rev: z.number().int().min(0) }).strict());
    const snapshot = rollbackGoalWorkspace(deps.db, {
      goalId,
      rev: body.rev,
      actor: c.get('session')?.deviceId ?? 'user',
    });
    try {
      projectGoalWorkspaceToSharedDir(deps.db, dataDir, { goalId });
    } catch {
      // Projection refresh is best-effort; CAS rollback already succeeded.
    }
    deps.wsHub.flushPendingEvents();
    return c.json({
      ...snapshot,
      managed_readme: getGoalWorkspaceManagedReadme(deps.db, goalId),
    });
  });

  app.get('/api/goals/:id/workspace/diff', (c) => {
    const goalId = c.req.param('id');
    const goal = deps.db.prepare('SELECT id FROM goals WHERE id = ?').get(goalId);
    if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${goalId}" not found`);
    const head = getGoalWorkspaceSnapshot(deps.db, goalId).head_rev;
    const fromRev = parseRevQuery(c.req.query('from'), 0);
    const toRev = parseRevQuery(c.req.query('to'), head);
    return c.json(diffGoalWorkspace(deps.db, goalId, fromRev, toRev));
  });

  app.get('/api/goals/:id/workspace/file', (c) => {
    const goalId = c.req.param('id');
    const filePath = c.req.query('path');
    if (!filePath) throw new AiloraError('ERR_VALIDATION', 'path is required');
    const rev = parseOptionalRevQuery(c.req.query('rev'));
    const file = readGoalWorkspaceFile(deps.db, dataDir, {
      goalId,
      path: filePath,
      ...(rev !== undefined ? { rev } : {}),
    });
    const mime = guessMimeType(file.path);
    const headers: Record<string, string> = {
      'content-type': mime,
      'content-length': String(file.bytes),
      'cache-control': 'no-cache',
      'x-ailora-sha256': file.sha256,
      ...buildRawFileSecurityHeaders(mime, {
        filename: file.path.split('/').at(-1) ?? 'file',
        forceDownload: c.req.query('download') === '1',
      }),
    };
    return new Response(new Uint8Array(file.data), { status: 200, headers });
  });

  app.post('/api/goals/:id/workspace/save-to-collection', async (c) => {
    const goalId = c.req.param('id');
    const body = await parseJsonRequest(
      c,
      z
        .object({
          path: z.string().min(1).max(400),
          rev: z.number().int().min(0).optional(),
          title: z.string().min(1).max(200).optional(),
        })
        .strict(),
    );
    const goal = deps.db.prepare('SELECT id, title FROM goals WHERE id = ?').get(goalId) as
      { id: string; title: string } | undefined;
    if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${goalId}" not found`);
    const file = readGoalWorkspaceFile(deps.db, dataDir, {
      goalId,
      path: body.path,
      ...(body.rev !== undefined ? { rev: body.rev } : {}),
    });
    const id = `lib_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    const mimeType = guessMimeType(file.path);
    const filename = body.title?.trim() || (file.path.split('/').at(-1) ?? goal.title);
    const ext = resolveUploadExt(filename, mimeType);
    const storagePath = `library/${id}${ext}`;
    const artifactKind =
      mimeType.startsWith('image/') ||
      mimeType.startsWith('video/') ||
      mimeType.startsWith('audio/')
        ? 'media'
        : mimeType.includes('markdown')
          ? 'markdown'
          : mimeType.includes('html')
            ? 'html_preview'
            : 'file';
    const item = withImmediateTx(deps.db, () => {
      writeCurrentLibraryFileAtomic({
        db: deps.db,
        dataDir,
        storagePath,
        bytes: file.data,
        previousBytes: null,
      });
      deps.db
        .prepare(
          `INSERT INTO library_items (
             id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path,
             bytes, tags_json, created_at
           ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          filename,
          artifactKind,
          mimeType,
          createHash('sha256').update(file.data).digest('hex'),
          storagePath,
          file.bytes,
          JSON.stringify(['goal_workspace', `source:goal:${goalId}`, `goal:${goalId}`]),
          nowIso,
        );
      if (isLibraryRevisionEligibleContent(file.data, mimeType)) {
        createInitialLibraryRevision({
          db: deps.db,
          dataDir,
          itemId: id,
          title: filename,
          bytes: file.data,
          createdAt: nowIso,
        });
      }
      appendEventLog(deps.db, {
        eventType: 'library.updated',
        entityType: 'library_item',
        entityId: id,
        payload: {
          title: filename,
          artifact_kind: artifactKind,
          source_goal_id: goalId,
          goal_workspace_path: file.path,
        },
        createdAt: nowIso,
      });
      return deps.db.prepare('SELECT * FROM library_items WHERE id = ?').get(id);
    });
    deps.wsHub.flushPendingEvents();
    return c.json(item, 201);
  });
}
