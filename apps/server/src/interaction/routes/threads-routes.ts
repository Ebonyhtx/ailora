import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  AiloraError,
  CursorPageQuerySchema,
  DeclarativeAnswerPayloadSchema,
  DeclarativeAnswerRecordSchema,
  DeclarativeUiComponentSchema,
  DeliveryIntentSchema,
  MAX_USER_REQUEST_CHARS,
  PostThreadMessageAcceptedSchema,
  safeJsonParse,
  stripInlineMarkdownForPlainTitle,
  toolsForProfileNames,
  validateDeclarativeAnswer,
  type PostThreadMessageAccepted,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../../db/index.js';
import {
  countPendingByThread,
  findInboxItemByClientMessageId,
} from '../../db/thread-inbox-store.js';
import { reassignThreadOwnedGoalsAndRoutines } from '../../orchestrator/index.js';
import { buildThreadContextStatus } from '../../steward/index.js';
import { estimateThreadBaseBudgetParts } from '../agent-core.js';
import { serializeMainToolDefinitionsForBudget } from '../tool-budget.js';
import { resolveTurnControl } from '../turn-control.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

const CreateThreadSchema = z
  .object({
    title: z.string().min(1).max(120).optional().default('新支线'),
    parent_thread_id: z.string().min(1).optional(),
    parent_message_id: z.string().min(1).optional(),
  })
  .strict();

const ComposerContextRefSchema = z
  .object({
    id: z.string().min(1).max(128),
    kind: z.enum(['library', 'board', 'goal', 'commitment', 'file', 'snippet', 'link']),
    title: z.string().min(1).max(200),
    subtitle: z.string().max(240).optional(),
    content: z.string().max(MAX_USER_REQUEST_CHARS).optional(),
    url: z.string().max(2048).optional(),
    library_item_id: z.string().max(128).optional(),
    board_id: z.string().max(128).optional(),
    path: z.string().max(400).optional(),
  })
  .strict();

const PostMessageSchema = z
  .object({
    text: z.string().max(MAX_USER_REQUEST_CHARS).default(''),
    attachments: z
      .array(z.object({ library_item_id: z.string().min(1).max(128) }).strict())
      .max(8)
      .optional(),
    refs: z.array(ComposerContextRefSchema).max(12).optional(),
    quote: z
      .object({
        message_id: z.string().min(1).max(128).optional(),
        role: z.enum(['user', 'ailora']),
        excerpt: z.string().min(1).max(4000),
      })
      .strict()
      .optional(),
    client_mutation_id: z.string().min(8).max(128).optional(),
    force_durable_run: z.boolean().optional(),
    delivery_intent: DeliveryIntentSchema.optional(),
  })
  .strict();

interface ResolvedAttachmentMeta {
  readonly library_item_id: string;
  readonly title: string;
  readonly mime_type: string;
  readonly artifact_kind: string;
  readonly bytes: number;
}

function resolveAttachmentMetaList(
  db: DatabaseSync,
  attachments: readonly { readonly library_item_id: string }[] | undefined,
): ResolvedAttachmentMeta[] {
  if (!attachments || attachments.length === 0) return [];
  const results: ResolvedAttachmentMeta[] = [];
  for (const ref of attachments) {
    const row = db
      .prepare(
        'SELECT id, title, mime_type, artifact_kind, bytes FROM library_items WHERE id = ? AND deleted_at IS NULL',
      )
      .get(ref.library_item_id) as
      | { id: string; title: string; mime_type: string; artifact_kind: string; bytes: number }
      | undefined;
    if (!row) continue;
    results.push({
      library_item_id: row.id,
      title: row.title,
      mime_type: row.mime_type,
      artifact_kind: row.artifact_kind,
      bytes: row.bytes,
    });
  }
  return results;
}

function deriveConciseBranchTitle(seedText: string): string {
  const clean = stripInlineMarkdownForPlainTitle(
    seedText
      .replace(/^(?:我想让你帮我关注[:：\s]*|请帮我|帮我|Ailora[，,\s]*)/i, '')
      .replace(/[\r\n]+/g, ' '),
  );
  if (!clean) return '新对话';
  return clean.length > 14 ? `${clean.slice(0, 14)}…` : clean;
}

function isPlaceholderBranchTitle(title: string): boolean {
  const t = title.trim();
  return (
    t.length === 0 || t === '新支线' || t === '新对话' || t === 'New Branch' || t === 'Untitled'
  );
}

function dismissPendingNonBlockingCardsInTx(
  db: DatabaseSync,
  threadId: string,
  nowIso: string,
): void {
  const pendingCards = db
    .prepare(
      `SELECT id, message_id FROM interaction_cards
       WHERE thread_id = ? AND status = 'pending' AND blocks_presence = 0`,
    )
    .all(threadId) as Array<{ id: string; message_id: string }>;

  for (const card of pendingCards) {
    db.prepare(
      `UPDATE interaction_cards
       SET status = 'dismissed', resolved_at = COALESCE(resolved_at, ?), updated_at = ?
       WHERE id = ?`,
    ).run(nowIso, nowIso, card.id);
    const msgRow = db
      .prepare('SELECT content_json FROM messages WHERE id = ?')
      .get(card.message_id) as { content_json: string } | undefined;
    if (msgRow) {
      try {
        const obj = JSON.parse(msgRow.content_json) as Record<string, unknown>;
        obj['status'] = 'dismissed';
        obj['resolved_at'] = nowIso;
        db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
          JSON.stringify(obj),
          card.message_id,
        );
      } catch {
        // Ignore malformed card JSON.
      }
    }
    appendEventLog(db, {
      eventType: 'card.updated',
      entityType: 'card',
      entityId: card.id,
      payload: {
        card_id: card.id,
        message_id: card.message_id,
        thread_id: threadId,
        status: 'dismissed',
      },
      createdAt: nowIso,
    });
  }
}

export function readThreadsPayload(
  deps: InteractionRouteDeps,
  options?: { readonly includeArchived?: boolean; readonly includeWorkspace?: boolean },
): { readonly items: Array<Record<string, unknown>> } {
  const includeArchived = options?.includeArchived === true;
  const includeWorkspace = options?.includeWorkspace === true;
  const clauses: string[] = [];
  if (!includeArchived) clauses.push('archived_at IS NULL');
  if (!includeWorkspace) clauses.push("kind <> 'workspace'");
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const sql = `SELECT * FROM threads
       ${where}
       ORDER BY CASE kind WHEN 'main' THEN 0 WHEN 'branch' THEN 1 ELSE 2 END,
                ${includeArchived ? '(archived_at IS NOT NULL) ASC,' : ''} pinned DESC, updated_at DESC`;
  const rows = deps.db.prepare(sql).all() as Array<Record<string, unknown>>;
  return { items: rows };
}

export function readThreadMessagesPayload(
  deps: InteractionRouteDeps,
  threadId: string,
  query?: { readonly cursor?: string | undefined; readonly limit?: string | number | undefined },
) {
  const threadRow = deps.db.prepare('SELECT id FROM threads WHERE id = ?').get(threadId) as
    { id: string } | undefined;
  if (!threadRow) {
    throw new AiloraError('ERR_NOT_FOUND', `Thread "${threadId}" not found`);
  }
  const parsedQuery = CursorPageQuerySchema.parse({
    cursor: query?.cursor,
    limit: query?.limit,
  });
  const cursorRowId = parsedQuery.cursor ? Number.parseInt(parsedQuery.cursor, 10) : null;
  const sql =
    cursorRowId && Number.isFinite(cursorRowId)
      ? `SELECT rowid AS _cursor, * FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?`
      : `SELECT rowid AS _cursor, * FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT ?`;

  const rows = (
    cursorRowId && Number.isFinite(cursorRowId)
      ? deps.db.prepare(sql).all(threadId, cursorRowId, parsedQuery.limit)
      : deps.db.prepare(sql).all(threadId, parsedQuery.limit)
  ) as Array<{ _cursor: number } & Record<string, unknown>>;

  const last = rows.at(-1);
  const items = [...rows].reverse();
  return {
    items,
    next_cursor: rows.length === parsedQuery.limit && last ? String(last._cursor) : null,
    active_stream: deps.router.getActiveStreamSnapshot(threadId),
  };
}

export function registerThreadsRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  app.get('/api/threads', (c) => {
    return c.json(
      readThreadsPayload(deps, {
        includeArchived: c.req.query('include_archived') === '1',
        includeWorkspace: c.req.query('include_workspace') === '1',
      }),
    );
  });

  app.post('/api/threads', async (c) => {
    const body = await parseJsonRequest(c, CreateThreadSchema);
    const id = `thr_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO threads (
           id, kind, title, parent_thread_id, parent_message_id, pinned, created_at, updated_at
         ) VALUES (?, 'branch', ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          id,
          body.title,
          body.parent_thread_id ?? 'thread_main',
          body.parent_message_id ?? null,
          nowIso,
          nowIso,
        );
    });
    const row = deps.db.prepare('SELECT * FROM threads WHERE id = ?').get(id);
    return c.json(row, 201);
  });

  app.patch('/api/threads/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(
      c,
      z
        .object({
          title: z.string().min(1).max(120).optional(),
          pinned: z.boolean().optional(),
          archived: z.boolean().optional(),
        })
        .strict(),
    );
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const existing = deps.db.prepare('SELECT id, kind FROM threads WHERE id = ?').get(id) as
        { id: string; kind: string } | undefined;
      if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Thread "${id}" not found`);
      if (existing.kind === 'workspace') {
        throw new AiloraError(
          'ERR_CONFLICT',
          'Workspace threads are managed by their owning Goal or App lifecycle',
        );
      }
      if (body.archived !== undefined && existing.kind === 'main') {
        throw new AiloraError('ERR_CONFLICT', 'Main companion thread cannot be archived');
      }
      if (body.title !== undefined) {
        deps.db
          .prepare('UPDATE threads SET title = ?, updated_at = ? WHERE id = ?')
          .run(body.title, nowIso, id);
      }
      if (body.pinned !== undefined) {
        deps.db
          .prepare('UPDATE threads SET pinned = ?, updated_at = ? WHERE id = ?')
          .run(body.pinned ? 1 : 0, nowIso, id);
      }
      if (body.archived !== undefined) {
        deps.db
          .prepare('UPDATE threads SET archived_at = ?, updated_at = ? WHERE id = ?')
          .run(body.archived ? nowIso : null, nowIso, id);
        appendEventLog(deps.db, {
          eventType: 'settings.updated',
          entityType: 'thread',
          entityId: id,
          payload: { thread_id: id, archived: body.archived },
          createdAt: nowIso,
        });
      }
    });
    if (body.archived !== undefined) {
      deps.wsHub.flushPendingEvents();
    }
    return c.json(deps.db.prepare('SELECT * FROM threads WHERE id = ?').get(id));
  });

  app.delete('/api/threads/:id', async (c) => {
    const id = c.req.param('id');
    const row = deps.db.prepare('SELECT kind FROM threads WHERE id = ?').get(id) as
      { kind: string } | undefined;
    if (!row) throw new AiloraError('ERR_NOT_FOUND', `Thread "${id}" not found`);
    if (row.kind === 'main') {
      throw new AiloraError('ERR_CONFLICT', 'Main companion thread cannot be deleted');
    }
    if (row.kind === 'workspace') {
      throw new AiloraError(
        'ERR_CONFLICT',
        'Workspace threads cannot be deleted directly; delete the owning Goal or App instead',
      );
    }
    deps.router.stopThreadGeneration(id);
    const inboxStop = deps.inboxCoordinator
      ? await deps.inboxCoordinator.stopThread(id, { cascade: true, reason: 'thread_deleted' })
      : null;
    if (!inboxStop?.cascaded && deps.onCascadeStopThread) {
      await deps.onCascadeStopThread(id, 'thread_deleted');
    }
    withImmediateTx(deps.db, () => {
      const nowIso = new Date().toISOString();
      // Thread-scoped Watch goals/routines have no DB FK to threads; move them to the main
      // companion thread before deleting the branch so scheduler ticks never spawn runs against
      // a deleted thread_id (which would fail the runs.thread_id FK and throw).
      reassignThreadOwnedGoalsAndRoutines(deps.db, {
        fromThreadId: id,
        toThreadId: 'thread_main',
        nowIso,
      });
      const orphanCards = deps.db
        .prepare(
          `SELECT c.id, c.message_id, c.run_id, c.title, m.content_json
         FROM interaction_cards c
         LEFT JOIN messages m ON m.id = c.message_id
         WHERE c.thread_id = ? AND c.status = 'pending'`,
        )
        .all(id) as Array<{
        id: string;
        message_id: string;
        run_id: string | null;
        title: string;
        content_json: string | null;
      }>;
      const orphanApprovals = deps.db
        .prepare(
          `SELECT a.id, a.card_message_id
         FROM approvals a
         JOIN runs r ON r.id = a.run_id
         WHERE r.thread_id = ? AND a.status = 'pending'`,
        )
        .all(id) as Array<{ id: string; card_message_id: string }>;

      deps.db
        .prepare(
          "UPDATE interaction_cards SET status = 'dismissed', resolved_at = ?, updated_at = ? WHERE thread_id = ? AND status = 'pending'",
        )
        .run(nowIso, nowIso, id);
      deps.db
        .prepare(
          `UPDATE approvals
         SET status = 'expired', decided_at = COALESCE(decided_at, ?)
         WHERE status = 'pending' AND run_id IN (SELECT id FROM runs WHERE thread_id = ?)`,
        )
        .run(nowIso, id);

      for (const oc of orphanCards) {
        let attentionId: string | null = null;
        if (oc.content_json) {
          try {
            const parsed = JSON.parse(oc.content_json) as { attention_id?: unknown };
            if (typeof parsed.attention_id === 'string') attentionId = parsed.attention_id;
          } catch {
            attentionId = null;
          }
        }
        if (attentionId) {
          deps.db
            .prepare(
              `UPDATE attention_queue
             SET resolved_at = COALESCE(resolved_at, ?),
                 suppressed_reason = COALESCE(suppressed_reason, 'thread_deleted')
             WHERE resolved_at IS NULL AND id = ?`,
            )
            .run(nowIso, attentionId);
        }
        deps.db
          .prepare(
            `UPDATE attention_queue
           SET resolved_at = COALESCE(resolved_at, ?),
               suppressed_reason = COALESCE(suppressed_reason, 'thread_deleted')
           WHERE resolved_at IS NULL AND kind = 'run_alert' AND ref_id = ?`,
          )
          .run(nowIso, oc.run_id ?? id);
        if (oc.run_id) {
          deps.db
            .prepare(
              `UPDATE attention_queue
             SET resolved_at = COALESCE(resolved_at, ?),
                 suppressed_reason = COALESCE(suppressed_reason, 'thread_deleted')
             WHERE resolved_at IS NULL AND dedupe_key = ?`,
            )
            .run(nowIso, `worker_card:${oc.run_id}:${oc.title.slice(0, 80)}`);
        }
        appendEventLog(deps.db, {
          eventType: 'card.updated',
          entityType: 'card',
          entityId: oc.id,
          payload: {
            card_id: oc.id,
            message_id: oc.message_id,
            thread_id: id,
            status: 'dismissed',
          },
          isTombstone: true,
          createdAt: nowIso,
        });
      }
      for (const oa of orphanApprovals) {
        appendEventLog(deps.db, {
          eventType: 'capsule.updated',
          entityType: 'approval',
          entityId: oa.id,
          payload: { approval_id: oa.id, status: 'expired' },
          isTombstone: true,
          createdAt: nowIso,
        });
      }

      deps.db.prepare('DELETE FROM messages_search_fts WHERE thread_id = ?').run(id);
      deps.db.prepare('DELETE FROM threads WHERE id = ?').run(id);
      appendEventLog(deps.db, {
        eventType: 'card.updated',
        entityType: 'thread',
        entityId: id,
        payload: { thread_id: id, deleted: true },
        isTombstone: true,
        createdAt: nowIso,
      });
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'thread',
        entityId: id,
        payload: { thread_id: id, deleted: true },
        isTombstone: true,
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, note: '删掉一段对话，不会抹掉我记住的事' });
  });

  app.get('/api/threads/:id/context-status', (c) => {
    const id = c.req.param('id');
    const threadRow = deps.db.prepare('SELECT id FROM threads WHERE id = ?').get(id) as
      { id: string } | undefined;
    if (!threadRow) {
      throw new AiloraError('ERR_NOT_FOUND', `Thread "${id}" not found`);
    }
    const routeMeta = deps.gateway.getPrimaryRouteMeta('dialogue', 'balanced');
    const baseParts = estimateThreadBaseBudgetParts(
      deps.db,
      deps.dataDir ?? deps.workspaceDataDir,
      id,
      JSON.stringify(toolsForProfileNames('main')),
      serializeMainToolDefinitionsForBudget(),
    );
    const status = buildThreadContextStatus({
      db: deps.db,
      threadId: id,
      contextWindow: routeMeta.inferred.contextWindow,
      baseParts,
    });
    return c.json(status);
  });

  app.get('/api/threads/:id/messages', (c) => {
    return c.json(
      readThreadMessagesPayload(deps, c.req.param('id'), {
        cursor: c.req.query('cursor'),
        limit: c.req.query('limit'),
      }),
    );
  });

  app.post('/api/threads/:id/messages', async (c) => {
    const threadId = c.req.param('id');
    const body = await parseJsonRequest(c, PostMessageSchema);
    const inboxCoordinator = deps.inboxCoordinator;

    if (!inboxCoordinator) {
      const outcome = await deps.router.handleUserTurn({
        threadId,
        text: body.text,
        attachments: body.attachments,
        refs: body.refs,
        quote: body.quote,
        clientMutationId: body.client_mutation_id,
        traceId: c.get('traceId'),
        forceDurableRun: body.force_durable_run,
        deliveryIntent: body.delivery_intent,
      });
      return c.json(outcome, outcome.deduplicated ? 200 : 201);
    }

    const cleanText = body.text.trim();
    const resolvedAttachments = resolveAttachmentMetaList(deps.db, body.attachments);
    const resolvedRefs = Array.isArray(body.refs) ? body.refs.slice(0, 12) : [];
    if (!cleanText && resolvedAttachments.length === 0 && resolvedRefs.length === 0) {
      throw new AiloraError('ERR_VALIDATION', 'Message text, reference, or attachment is required');
    }

    const threadRow = deps.db
      .prepare('SELECT id, kind, title FROM threads WHERE id = ?')
      .get(threadId) as { id: string; kind: string; title: string } | undefined;
    if (!threadRow) {
      throw new AiloraError('ERR_NOT_FOUND', `Thread "${threadId}" not found`);
    }

    const nowIso = new Date().toISOString();
    const control = resolveTurnControl(cleanText);
    if (control.kind === 'stop' && resolvedAttachments.length === 0 && resolvedRefs.length === 0) {
      const persisted = withImmediateTx(deps.db, () => {
        if (body.client_mutation_id) {
          const existing = deps.db
            .prepare('SELECT * FROM messages WHERE client_mutation_id = ?')
            .get(body.client_mutation_id) as Record<string, unknown> | undefined;
          if (existing) {
            return { deduplicated: true, userMessage: existing };
          }
        }
        const userMsgId = `msg_${randomUUID()}`;
        const contentObj: Record<string, unknown> = { text: cleanText };
        deps.db
          .prepare(
            `INSERT INTO messages (
               id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at,
               cited_claim_ids_json
             ) VALUES (?, ?, 'user', ?, ?, NULL, 0, ?, '[]')`,
          )
          .run(
            userMsgId,
            threadId,
            JSON.stringify(contentObj),
            body.client_mutation_id ?? null,
            nowIso,
          );
        deps.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(nowIso, threadId);
        appendEventLog(deps.db, {
          eventType: 'message.created',
          entityType: 'message',
          entityId: userMsgId,
          payload: {
            message_id: userMsgId,
            thread_id: threadId,
            role: 'user',
            content: contentObj,
          },
          createdAt: nowIso,
        });
        const created = deps.db
          .prepare('SELECT * FROM messages WHERE id = ?')
          .get(userMsgId) as Record<string, unknown>;
        return { deduplicated: false, userMessage: created };
      });
      if (persisted.deduplicated) {
        return c.json(
          {
            deduplicated: true,
            kind: 'system_notice' as const,
            userMessage: persisted.userMessage,
            notice: { notice: 'turn_stopped' as const },
          },
          200,
        );
      }
      const inboxStop = await inboxCoordinator.stopThread(threadId, {
        cascade: true,
        reason: 'user_stopped',
      });
      const routerStop = deps.router.stopThreadGeneration(threadId, nowIso);
      let cascaded = inboxStop.cascaded;
      if (!cascaded && deps.onCascadeStopThread) {
        await deps.onCascadeStopThread(threadId, 'user_stopped');
        cascaded = true;
      }
      const noticeCode =
        inboxStop.stopped || routerStop.stopped
          ? ('turn_stopped' as const)
          : cascaded
            ? ('run_stopped' as const)
            : ('no_active_turn' as const);
      deps.wsHub.emitPresence('idle', nowIso);
      deps.wsHub.broadcastFrame({
        kind: 'system.notice',
        thread_id: threadId,
        notice: noticeCode,
      });
      deps.wsHub.flushPendingEvents();
      return c.json(
        {
          deduplicated: false,
          kind: 'system_notice' as const,
          userMessage: persisted.userMessage,
          notice: { notice: noticeCode },
          stopped: inboxStop.stopped || routerStop.stopped,
        },
        200,
      );
    }

    const result = withImmediateTx(
      deps.db,
      (): { readonly status: 200 | 202; readonly payload: PostThreadMessageAccepted } => {
        if (body.client_mutation_id) {
          const existingMsg = deps.db
            .prepare('SELECT id, thread_id, created_at FROM messages WHERE client_mutation_id = ?')
            .get(body.client_mutation_id) as
            { id: string; thread_id: string; created_at: string } | undefined;
          const existingInbox = findInboxItemByClientMessageId(
            deps.db,
            threadId,
            body.client_mutation_id,
          );
          if (existingMsg || existingInbox) {
            const payload = PostThreadMessageAcceptedSchema.parse({
              accepted: true,
              deduplicated: true,
              thread_id: threadId,
              message_id: existingMsg?.id ?? existingInbox?.source_message_id ?? existingInbox!.id,
              inbox_item_id: existingInbox?.id ?? existingMsg!.id,
              inbox_status: existingInbox?.status ?? 'processed',
              queued_ahead: countPendingByThread(deps.db, threadId),
              active_turn: inboxCoordinator.isThreadActive(threadId),
              created_at: existingMsg?.created_at ?? existingInbox!.created_at,
            });
            return { status: 200, payload };
          }
        }

        const userMsgId = `msg_${randomUUID()}`;
        const contentObj: Record<string, unknown> = {
          text: cleanText,
          ...(body.quote ? { quote: body.quote } : {}),
          ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
          ...(resolvedRefs.length > 0 ? { refs: resolvedRefs } : {}),
        };
        deps.db
          .prepare(
            `INSERT INTO messages (
               id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at,
               cited_claim_ids_json
             ) VALUES (?, ?, 'user', ?, ?, NULL, 0, ?, '[]')`,
          )
          .run(
            userMsgId,
            threadId,
            JSON.stringify(contentObj),
            body.client_mutation_id ?? null,
            nowIso,
          );
        deps.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(nowIso, threadId);

        if (threadRow.kind === 'branch' && isPlaceholderBranchTitle(threadRow.title)) {
          const fallbackTitleSeed =
            cleanText ||
            [
              ...resolvedRefs.map((r) => `[${r.title}]`),
              ...resolvedAttachments.map((a) => `[${a.title}]`),
            ].join(' ');
          const quickTitle = deriveConciseBranchTitle(fallbackTitleSeed);
          deps.db
            .prepare('UPDATE threads SET title = ?, updated_at = ? WHERE id = ?')
            .run(quickTitle, nowIso, threadId);
          appendEventLog(deps.db, {
            eventType: 'settings.updated',
            entityType: 'thread',
            entityId: threadId,
            payload: { thread_id: threadId, title: quickTitle },
            createdAt: nowIso,
          });
        }

        dismissPendingNonBlockingCardsInTx(deps.db, threadId, nowIso);

        appendEventLog(deps.db, {
          eventType: 'message.created',
          entityType: 'message',
          entityId: userMsgId,
          payload: {
            message_id: userMsgId,
            thread_id: threadId,
            role: 'user',
            content: contentObj,
          },
          createdAt: nowIso,
        });

        const enqueued = inboxCoordinator.enqueue({
          threadId,
          kind: 'user_message',
          senderRole: 'user',
          sourceMessageId: userMsgId,
          clientMessageId: body.client_mutation_id,
          priority: 0,
          payload: {
            text: cleanText,
            ...(resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
            ...(resolvedRefs.length > 0 ? { refs: resolvedRefs } : {}),
            ...(body.quote ? { quote: body.quote } : {}),
            ...(body.delivery_intent ? { delivery_intent: body.delivery_intent } : {}),
            trace_id: c.get('traceId'),
          },
          nowIso,
        });

        const payload = PostThreadMessageAcceptedSchema.parse({
          accepted: true,
          deduplicated: enqueued.deduplicated,
          thread_id: threadId,
          message_id: userMsgId,
          inbox_item_id: enqueued.item.id,
          inbox_status: enqueued.item.status,
          queued_ahead: enqueued.queuedAhead,
          active_turn: enqueued.activeTurn,
          created_at: nowIso,
        });
        return { status: enqueued.deduplicated ? 200 : 202, payload };
      },
    );

    return c.json(result.payload, result.status);
  });

  app.post('/api/threads/:id/stop', async (c) => {
    const threadId = c.req.param('id');
    const nowIso = new Date().toISOString();
    const inboxStop = deps.inboxCoordinator
      ? await deps.inboxCoordinator.stopThread(threadId, {
          cascade: true,
          reason: 'user_stopped',
        })
      : null;
    const routerStop = deps.router.stopThreadGeneration(threadId, nowIso);
    let cascaded = inboxStop?.cascaded ?? false;
    if (!cascaded && deps.onCascadeStopThread) {
      await deps.onCascadeStopThread(threadId, 'user_stopped');
      cascaded = true;
    }
    const stopped = Boolean(inboxStop?.stopped || routerStop.stopped);
    if (stopped) {
      deps.wsHub.emitPresence('idle', nowIso);
    }
    return c.json({
      stopped,
      streamId: routerStop.streamId,
      cascaded,
    });
  });

  app.post('/api/messages/:id/declarative-blocks/:blockId/answer', async (c) => {
    const messageId = c.req.param('id');
    const blockId = c.req.param('blockId');
    const payload = await parseJsonRequest(c, DeclarativeAnswerPayloadSchema);
    const result = withImmediateTx(deps.db, () => {
      const row = deps.db
        .prepare('SELECT id, thread_id, role, content_json FROM messages WHERE id = ?')
        .get(messageId) as
        | {
            id: string;
            thread_id: string;
            role: string;
            content_json: string;
          }
        | undefined;
      if (!row || row.role !== 'ailora') {
        throw new AiloraError('ERR_NOT_FOUND', `Message "${messageId}" not found`);
      }
      const content = safeJsonParse<unknown>(row.content_json);
      if (!content || typeof content !== 'object' || Array.isArray(content)) {
        throw new AiloraError('ERR_VALIDATION', 'Message content is not a JSON object');
      }
      const contentRecord = content as Record<string, unknown>;
      const blocks = Array.isArray(contentRecord['blocks']) ? contentRecord['blocks'] : [];
      const matchingBlocks = blocks.filter(
        (candidate) =>
          candidate &&
          typeof candidate === 'object' &&
          !Array.isArray(candidate) &&
          (candidate as Record<string, unknown>)['id'] === blockId,
      );
      if (matchingBlocks.length === 0) {
        throw new AiloraError('ERR_NOT_FOUND', `Declarative block "${blockId}" not found`);
      }
      if (matchingBlocks.length > 1) {
        throw new AiloraError('ERR_VALIDATION', `Declarative block "${blockId}" is ambiguous`);
      }
      const rawBlock = matchingBlocks[0];
      const parsedBlock = DeclarativeUiComponentSchema.safeParse(rawBlock);
      if (!parsedBlock.success) {
        throw new AiloraError('ERR_VALIDATION', 'Stored declarative block is invalid', {
          details: { issues: parsedBlock.error.issues },
        });
      }
      const checked = validateDeclarativeAnswer(parsedBlock.data, payload);
      if (!checked.ok) {
        throw new AiloraError('ERR_VALIDATION', 'Declarative answer does not match the component', {
          details: { issues: checked.issues },
        });
      }
      const nowIso = new Date().toISOString();
      const receiptId = `drc_${randomUUID()}`;
      const answer = DeclarativeAnswerRecordSchema.parse({
        ...payload,
        block_id: blockId,
        submitted_at: nowIso,
        submitted_by_device_id: c.get('session').deviceId,
        receipt_id: receiptId,
      });
      const existingAnswersRaw = contentRecord['block_answers'];
      const existingAnswers =
        existingAnswersRaw &&
        typeof existingAnswersRaw === 'object' &&
        !Array.isArray(existingAnswersRaw)
          ? (existingAnswersRaw as Record<string, unknown>)
          : {};
      const updatedContent = {
        ...contentRecord,
        block_answers: {
          ...existingAnswers,
          [blockId]: answer,
        },
      };
      deps.db
        .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
        .run(JSON.stringify(updatedContent), row.id);
      appendEventLog(deps.db, {
        eventType: 'message.updated',
        entityType: 'message',
        entityId: row.id,
        payload: {
          message_id: row.id,
          thread_id: row.thread_id,
          block_id: blockId,
          component_type: answer.type,
          receipt_id: receiptId,
        },
        createdAt: nowIso,
      });
      appendAuditLog(deps.db, {
        actor: c.get('session').deviceId,
        plane: 'interaction',
        action: 'declarative_block.answered',
        targetRef: row.id,
        metadata: {
          message_id: row.id,
          thread_id: row.thread_id,
          block_id: blockId,
          component_type: answer.type,
          receipt_id: receiptId,
        },
        timestamp: nowIso,
      });
      return { row, answer, receiptId };
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      receipt_id: result.receiptId,
      message_id: result.row.id,
      thread_id: result.row.thread_id,
      block_id: blockId,
      answer: result.answer,
    });
  });
}
