import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { createNodeWebSocket, type NodeWebSocket } from '@hono/node-ws';
import type { Logger } from 'pino';
import { z } from 'zod';
import {
  COLOR_TOKEN_KEYS,
  auditThemeContrast,
  getThemeColors,
  isThemeId,
  type ThemeColorTokens,
} from '@ailora/design-tokens';
import {
  AiloraError,
  ApprovalDecisionInputSchema,
  BoardManifestSchema,
  CredentialHandleSchema,
  CursorPageQuerySchema,
  FocusModeSchema,
  safeJsonParse,
} from '@ailora/protocol';
import type { ApprovalGate } from '../approval/index.js';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import { TierCatalogSchema, type ModelGateway } from '../llm/index.js';
import { BUILT_IN_SOPS, RoutineScheduler, type RunStore } from '../orchestrator/index.js';
import {
  loadCharacterState,
  updateCharacterState,
  type AttentionTriageEngine,
  type IdentityAndMarkdownProjector,
  type IdentityDocKey,
  type MemorySteward,
} from '../steward/index.js';
import type { AuthAndPairingService, AuthenticatedSession } from './auth.js';
import { createAiloraLogger } from './logger.js';
import type { DualModeTurnRouter } from './router.js';
import type { RealtimeWsHub, WsSendSink } from './ws-hub.js';

export const SESSION_COOKIE_NAME = 'ailora_session';

type HonoEnv = {
  Variables: {
    session: AuthenticatedSession;
    traceId: string;
  };
};

export interface CreateInteractionAppDeps {
  readonly db: DatabaseSync;
  readonly auth: AuthAndPairingService;
  readonly wsHub: RealtimeWsHub;
  readonly router: DualModeTurnRouter;
  readonly runStore: RunStore;
  readonly approvalGate: ApprovalGate;
  readonly steward: MemorySteward;
  readonly projector: IdentityAndMarkdownProjector;
  readonly triage: AttentionTriageEngine;
  readonly gateway: ModelGateway;
  readonly logger?: Logger | undefined;
  readonly secureCookies?: boolean | undefined;
  readonly allowedOrigins?: readonly string[] | undefined;
  readonly staticDir?: string | undefined;
  readonly scheduler?: RoutineScheduler | undefined;
  readonly onRunSpawned?: (() => void) | undefined;
}

const InviteCreateSchema = z
  .object({
    ttl_seconds: z.number().int().min(30).max(300).optional(),
  })
  .strict();

const InviteRedeemSchema = z
  .object({
    invite_id: z.string().min(1),
    one_time_secret: z.string().min(1),
    client_x25519_pub: z.string().optional(),
    device_name: z.string().min(1).max(80).default('Paired Device'),
    platform: z.enum(['web', 'pwa', 'ios', 'android', 'desktop', 'cli']).default('web'),
    web_cookie: z.boolean().optional(),
  })
  .strict();

const FocusUpdateSchema = z
  .object({
    focus_mode: FocusModeSchema,
  })
  .strict();

const CreateThreadSchema = z
  .object({
    title: z.string().min(1).max(120),
    parent_thread_id: z.string().min(1).optional(),
    parent_message_id: z.string().min(1).optional(),
  })
  .strict();

const PostMessageSchema = z
  .object({
    text: z.string().min(1).max(32_000),
    client_mutation_id: z.string().min(8).max(128).optional(),
    force_durable_run: z.boolean().optional(),
  })
  .strict();

const SparkCreateSchema = z
  .object({
    content: z.string().min(1).max(2000),
    source_thread_id: z.string().optional(),
    source_message_id: z.string().optional(),
  })
  .strict();

const SparkPatchSchema = z
  .object({
    status: z.enum(['captured', 'triaged', 'promoted_goal', 'archived']),
    linked_goal_id: z.string().nullable().optional(),
  })
  .strict();

const IdentityPutSchema = z
  .object({
    content_md: z.string().min(1).max(64_000),
  })
  .strict();

const SettingsPatchSchema = z
  .object({
    focus_mode: FocusModeSchema.optional(),
    locale: z.enum(['zh-CN', 'en-US']).optional(),
    timezone: z.string().min(1).max(64).optional(),
    memory_paused: z.boolean().optional(),
    theme_id: z.string().optional(),
    custom_palette: z.record(z.string()).optional(),
  })
  .strict();

const BoardCreateSchema = BoardManifestSchema.extend({
  sort_order: z.number().int().optional(),
});

const BoardPatchSchema = z
  .object({
    title: z.string().min(1).max(48).optional(),
    icon: z.string().min(1).max(32).optional(),
    pinned_to_rail: z.boolean().optional(),
    sort_order: z.number().int().optional(),
    archived_to_home_at: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict();

const RollbackBodySchema = z
  .object({
    claim_id: z.string().min(1),
    target_version: z.number().int().positive(),
    reason: z.string().max(240).optional(),
  })
  .strict();

async function parseJsonRequest<T>(
  c: { req: { text(): Promise<string> } },
  schema: z.ZodType<T>,
): Promise<T> {
  const raw = await c.req.text();
  return safeJsonParse(raw || '{}', schema);
}

function getBearerToken(authHeader: string | undefined): string | undefined {
  if (!authHeader) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim();
}

function countActiveDevices(db: DatabaseSync): number {
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM devices WHERE revoked_at IS NULL').get() as {
    cnt: number;
  };
  return row.cnt;
}

/**
 * Builds the Interaction Plane Hono HTTP & WebSocket application (`docs/03` Section 3).
 */
export function createInteractionApp(deps: CreateInteractionAppDeps): {
  readonly app: Hono<HonoEnv>;
  readonly injectWebSocket: NodeWebSocket['injectWebSocket'];
} {
  const logger = deps.logger ?? createAiloraLogger({ level: 'silent' });
  const app = new Hono<HonoEnv>();
  const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });

  app.use('*', async (c, next) => {
    const traceId = c.req.header('x-trace-id') ?? `tr_${randomUUID()}`;
    c.set('traceId', traceId);
    const start = Date.now();
    await next();
    const resHeaders = c.res.headers;
    resHeaders.set('X-Content-Type-Options', 'nosniff');
    resHeaders.set('Referrer-Policy', 'strict-origin-when-cross-origin');
    resHeaders.set('Permissions-Policy', 'camera=(), geolocation=(), microphone=()');
    resHeaders.set('X-Frame-Options', 'DENY');
    resHeaders.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    logger.info({
      trace_id: traceId,
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      duration_ms: Date.now() - start,
    });
  });

  app.onError((err, c) => {
    const traceId = c.get('traceId') ?? `tr_${randomUUID()}`;
    if (err instanceof AiloraError) {
      return c.json(err.toEnvelope(traceId), err.httpStatus as 400);
    }
    logger.error({ trace_id: traceId, err }, 'Unhandled interaction gateway error');
    const wrapped = new AiloraError(
      'ERR_INTERNAL',
      err instanceof Error ? err.message : 'Internal server error',
      { traceId },
    );
    return c.json(wrapped.toEnvelope(traceId), 500);
  });

  // Public healthz liveness check
  app.get('/healthz', (c) => {
    const activeRuns = deps.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval')",
      )
      .get() as { cnt: number };
    const walRow = deps.db.prepare('PRAGMA journal_mode').get() as
      { journal_mode?: string } | undefined;
    return c.json({
      ok: true,
      brain: 'ok',
      journal_mode: walRow?.journal_mode ?? 'unknown',
      active_runs: activeRuns.cnt,
    });
  });

  // Unauthenticated session state probe (prevents noisy Day-0 401 bursts before pairing)
  app.get('/api/auth/session', (c) => {
    const canBootstrap = countActiveDevices(deps.db) === 0;
    const bearerToken = getBearerToken(c.req.header('authorization'));
    const cookieSessionToken = getCookie(c, SESSION_COOKIE_NAME);
    if (!bearerToken && !cookieSessionToken) {
      return c.json({ paired: false, can_bootstrap: canBootstrap });
    }
    try {
      const session = deps.auth.authenticateHttp({
        method: 'GET',
        bearerToken,
        cookieSessionToken,
        originHeader: c.req.header('origin'),
        hostHeader: c.req.header('host'),
        allowedOrigins: deps.allowedOrigins,
      });
      return c.json({
        paired: true,
        can_bootstrap: false,
        device_id: session.deviceId,
        platform: session.platform,
      });
    } catch {
      return c.json({ paired: false, can_bootstrap: canBootstrap });
    }
  });

  // Pairing invites: bootstrap open only if 0 devices exist, otherwise require authenticated device
  app.post('/api/pairing/invites', async (c) => {
    const activeCount = countActiveDevices(deps.db);
    if (activeCount > 0) {
      deps.auth.authenticateHttp({
        method: c.req.method,
        bearerToken: getBearerToken(c.req.header('authorization')),
        cookieSessionToken: getCookie(c, SESSION_COOKIE_NAME),
        originHeader: c.req.header('origin'),
        hostHeader: c.req.header('host'),
        allowedOrigins: deps.allowedOrigins,
      });
    }
    const body = await parseJsonRequest(c, InviteCreateSchema);
    const invite = deps.auth.createPairingInvite({ ttlSeconds: body.ttl_seconds });
    return c.json(invite, 201);
  });

  app.post('/api/pairing/redeem', async (c) => {
    const body = await parseJsonRequest(c, InviteRedeemSchema);
    const clientIp = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? '127.0.0.1';
    const platform = body.platform ?? 'web';
    const redeemed = deps.auth.redeemPairingInvite({
      inviteId: body.invite_id,
      oneTimeSecret: body.one_time_secret,
      clientX25519Pub: body.client_x25519_pub,
      deviceName: body.device_name ?? 'Paired Device',
      platform,
      clientIp,
      userAgent: c.req.header('user-agent'),
      createWebSession: body.web_cookie ?? (platform === 'web' || platform === 'pwa'),
    });

    if (redeemed.sessionToken) {
      setCookie(c, SESSION_COOKIE_NAME, redeemed.sessionToken, {
        httpOnly: true,
        sameSite: 'Strict',
        secure: deps.secureCookies ?? false,
        path: '/',
        maxAge: 30 * 24 * 60 * 60,
      });
      return c.json({
        device_id: redeemed.deviceId,
        sas_code: redeemed.sasCode,
        auth_mode: 'cookie',
      });
    }

    return c.json({
      device_id: redeemed.deviceId,
      sas_code: redeemed.sasCode,
      device_token: redeemed.deviceToken,
      auth_mode: 'bearer',
    });
  });

  // All remaining /api/* endpoints require valid Bearer or HttpOnly Session Cookie
  app.use('/api/*', async (c, next) => {
    const session = deps.auth.authenticateHttp({
      method: c.req.method,
      bearerToken: getBearerToken(c.req.header('authorization')),
      cookieSessionToken: getCookie(c, SESSION_COOKIE_NAME),
      originHeader: c.req.header('origin'),
      hostHeader: c.req.header('host'),
      allowedOrigins: deps.allowedOrigins,
    });
    c.set('session', session);
    await next();
  });

  app.post('/api/ws-ticket', (c) => {
    const ticket = deps.auth.mintWsTicket(c.get('session'));
    return c.json(ticket);
  });

  app.get('/api/devices', (c) => c.json({ items: deps.auth.listDevices() }));

  app.delete('/api/devices/:id', (c) => {
    const revoked = deps.auth.revokeDevice(c.req.param('id'));
    if (!revoked) {
      throw new AiloraError('ERR_NOT_FOUND', `Device "${c.req.param('id')}" not found`);
    }
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true });
  });

  app.get('/api/attention/capsule', (c) => {
    const state = deps.db
      .prepare(
        'SELECT focus_mode, interruption_budget_daily, interrupts_today FROM user_state WHERE id = 1',
      )
      .get();
    const pendingApprovals = deps.db
      .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at DESC LIMIT 20")
      .all();
    const sparksCount = deps.db
      .prepare("SELECT COUNT(*) AS cnt FROM sparks WHERE status = 'captured'")
      .get() as { cnt: number };

    return c.json({
      user_state: state,
      capsule_items: deps.triage.getCapsuleItems(),
      pending_approvals: pendingApprovals,
      unreviewed_sparks_count: sparksCount.cnt,
    });
  });

  app.patch('/api/focus-mode', async (c) => {
    const body = await parseJsonRequest(c, FocusUpdateSchema);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare('UPDATE user_state SET focus_mode = ?, updated_at = ? WHERE id = 1')
        .run(body.focus_mode, nowIso);
      appendEventLog(deps.db, {
        eventType: 'focus.updated',
        entityType: 'user_state',
        entityId: '1',
        payload: { focus_mode: body.focus_mode },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ focus_mode: body.focus_mode, updated_at: nowIso });
  });

  app.get('/api/threads', (c) => {
    const rows = deps.db
      .prepare(
        'SELECT * FROM threads WHERE archived_at IS NULL ORDER BY pinned DESC, updated_at DESC',
      )
      .all();
    return c.json({ items: rows });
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
        .object({ title: z.string().min(1).max(120).optional(), pinned: z.boolean().optional() })
        .strict(),
    );
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const existing = deps.db.prepare('SELECT id FROM threads WHERE id = ?').get(id);
      if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Thread "${id}" not found`);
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
    });
    return c.json(deps.db.prepare('SELECT * FROM threads WHERE id = ?').get(id));
  });

  app.delete('/api/threads/:id', (c) => {
    const id = c.req.param('id');
    const row = deps.db.prepare('SELECT kind FROM threads WHERE id = ?').get(id) as
      { kind: string } | undefined;
    if (!row) throw new AiloraError('ERR_NOT_FOUND', `Thread "${id}" not found`);
    if (row.kind === 'main') {
      throw new AiloraError('ERR_CONFLICT', 'Main companion thread cannot be deleted');
    }
    withImmediateTx(deps.db, () => {
      deps.db.prepare('DELETE FROM messages_fts WHERE thread_id = ?').run(id);
      deps.db.prepare('DELETE FROM threads WHERE id = ?').run(id);
    });
    return c.json({ ok: true, note: '删掉一段对话，不会抹掉我记住的事' });
  });

  app.get('/api/threads/:id/messages', (c) => {
    const id = c.req.param('id');
    const parsedQuery = CursorPageQuerySchema.parse({
      cursor: c.req.query('cursor'),
      limit: c.req.query('limit'),
    });
    const cursorRowId = parsedQuery.cursor ? Number.parseInt(parsedQuery.cursor, 10) : null;
    const sql =
      cursorRowId && Number.isFinite(cursorRowId)
        ? `SELECT rowid AS _cursor, * FROM messages WHERE thread_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?`
        : `SELECT rowid AS _cursor, * FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT ?`;

    const rows = (
      cursorRowId && Number.isFinite(cursorRowId)
        ? deps.db.prepare(sql).all(id, cursorRowId, parsedQuery.limit)
        : deps.db.prepare(sql).all(id, parsedQuery.limit)
    ) as Array<{ _cursor: number } & Record<string, unknown>>;

    const last = rows.at(-1);
    return c.json({
      items: [...rows].reverse(),
      next_cursor: rows.length === parsedQuery.limit && last ? String(last._cursor) : null,
    });
  });

  app.post('/api/threads/:id/messages', async (c) => {
    const body = await parseJsonRequest(c, PostMessageSchema);
    const outcome = await deps.router.handleUserTurn({
      threadId: c.req.param('id'),
      text: body.text,
      clientMutationId: body.client_mutation_id,
      traceId: c.get('traceId'),
      forceDurableRun: body.force_durable_run,
    });
    return c.json(outcome, outcome.deduplicated ? 200 : 201);
  });

  app.post('/api/threads/:id/stop', (c) => {
    return c.json(deps.router.stopThreadGeneration(c.req.param('id')));
  });

  app.get('/api/sparks', (c) => {
    const rows = deps.db.prepare('SELECT * FROM sparks ORDER BY created_at DESC LIMIT 100').all();
    return c.json({ items: rows });
  });

  app.post('/api/sparks', async (c) => {
    const body = await parseJsonRequest(c, SparkCreateSchema);
    const spark = deps.steward.captureSpark({
      content: body.content,
      sourceThreadId: body.source_thread_id,
      sourceMessageId: body.source_message_id,
    });
    deps.wsHub.flushPendingEvents();
    return c.json(spark, 201);
  });

  app.patch('/api/sparks/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, SparkPatchSchema);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const res = deps.db
        .prepare('UPDATE sparks SET status = ?, linked_goal_id = ?, updated_at = ? WHERE id = ?')
        .run(body.status, body.linked_goal_id ?? null, nowIso, id);
      if (res.changes === 0) throw new AiloraError('ERR_NOT_FOUND', `Spark "${id}" not found`);
      appendEventLog(deps.db, {
        eventType: 'spark.updated',
        entityType: 'spark',
        entityId: id,
        payload: { spark_id: id, status: body.status },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(deps.db.prepare('SELECT * FROM sparks WHERE id = ?').get(id));
  });

  app.get('/api/approvals', (c) => {
    const rows = deps.db
      .prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT 100')
      .all();
    return c.json({ items: rows });
  });

  app.post('/api/approvals/:id/decide', async (c) => {
    const body = await parseJsonRequest(c, ApprovalDecisionInputSchema);
    const updated = deps.approvalGate.decideApproval(c.req.param('id'), body);
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.post('/api/cards/:id/interact', (c) => {
    const id = c.req.param('id');
    const approval = deps.approvalGate.getById(id);
    if (!approval) {
      throw new AiloraError('ERR_NOT_FOUND', `Card or approval "${id}" not found`);
    }
    return c.json({
      approval,
      reissue_required: approval.status === 'expired',
    });
  });

  app.get('/api/runs', (c) => {
    const rows = deps.db.prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT 100').all();
    return c.json({ items: rows });
  });

  app.get('/api/runs/:id', (c) => {
    const run = deps.runStore.requireRun(c.req.param('id'));
    const steps = deps.db
      .prepare('SELECT * FROM run_steps WHERE run_id = ? ORDER BY step_index ASC')
      .all(run.id);
    const checkpoint = deps.runStore.getLatestCheckpoint(run.id);
    return c.json({ run, steps, latest_checkpoint: checkpoint });
  });

  app.post('/api/runs/:id/stop', (c) => {
    const stopped = deps.runStore.requestExplicitStop(c.req.param('id'));
    deps.wsHub.flushPendingEvents();
    return c.json(stopped);
  });

  app.get('/api/goals', (c) => {
    const rows = deps.db.prepare('SELECT * FROM goals ORDER BY updated_at DESC').all();
    return c.json({ items: rows });
  });

  app.get('/api/boards', (c) => {
    const rows = deps.db
      .prepare('SELECT * FROM boards ORDER BY pinned_to_rail DESC, sort_order ASC, created_at ASC')
      .all();
    return c.json({ items: rows });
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
            data_bindings: body.data_bindings,
            allowed_actions: body.allowed_actions,
          }),
          nowIso,
          nowIso,
        );
      appendEventLog(deps.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: body.id,
        payload: { board_id: body.id, slug: body.slug, title: body.title },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(deps.db.prepare('SELECT * FROM boards WHERE id = ?').get(body.id), 201);
  });

  app.patch('/api/boards/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, BoardPatchSchema);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const row = deps.db.prepare('SELECT id FROM boards WHERE id = ?').get(id);
      if (!row) throw new AiloraError('ERR_NOT_FOUND', `Board "${id}" not found`);
      if (body.title !== undefined) {
        deps.db
          .prepare('UPDATE boards SET title = ?, updated_at = ? WHERE id = ?')
          .run(body.title, nowIso, id);
      }
      if (body.pinned_to_rail !== undefined) {
        deps.db
          .prepare('UPDATE boards SET pinned_to_rail = ?, updated_at = ? WHERE id = ?')
          .run(body.pinned_to_rail ? 1 : 0, nowIso, id);
      }
      if (body.archived_to_home_at !== undefined) {
        deps.db
          .prepare('UPDATE boards SET archived_to_home_at = ?, updated_at = ? WHERE id = ?')
          .run(body.archived_to_home_at, nowIso, id);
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
    return c.json(deps.db.prepare('SELECT * FROM boards WHERE id = ?').get(id));
  });

  app.delete('/api/boards/:id', (c) => {
    const id = c.req.param('id');
    withImmediateTx(deps.db, () => {
      const res = deps.db.prepare('DELETE FROM boards WHERE id = ?').run(id);
      if (res.changes === 0) throw new AiloraError('ERR_NOT_FOUND', `Board "${id}" not found`);
      appendEventLog(deps.db, {
        eventType: 'board.updated',
        entityType: 'board',
        entityId: id,
        payload: { board_id: id },
        isTombstone: true,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true });
  });

  app.get('/api/library', (c) => {
    const rows = deps.db
      .prepare(
        'SELECT * FROM library_items WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 100',
      )
      .all();
    return c.json({ items: rows });
  });

  app.get('/api/identity/files', (c) => {
    return c.json({ items: deps.projector.getIdentityDocs() });
  });

  app.put('/api/identity/files/:name', async (c) => {
    const name = c.req.param('name');
    if (name !== 'IDENTITY.md' && name !== 'SOUL.md' && name !== 'MEMORY.md') {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Identity file must be IDENTITY.md, SOUL.md, or MEMORY.md',
      );
    }
    const body = await parseJsonRequest(c, IdentityPutSchema);
    const result = deps.projector.reconcileUserEdit(name as IdentityDocKey, body.content_md);
    deps.wsHub.flushPendingEvents();
    return c.json(result);
  });

  app.get('/api/memory/claims', (c) => {
    const query = c.req.query('q') ?? '';
    return c.json({ items: deps.steward.recallClaims({ query, limit: 30 }) });
  });

  app.delete('/api/memory/claims/:id', (c) => {
    const forgotten = deps.steward.forgetClaim(c.req.param('id'));
    deps.wsHub.flushPendingEvents();
    return c.json(forgotten);
  });

  app.post('/api/memory/rollback', async (c) => {
    const body = await parseJsonRequest(c, RollbackBodySchema);
    const restored = deps.steward.rollbackClaimToVersion(
      body.claim_id,
      body.target_version,
      body.reason,
    );
    deps.wsHub.flushPendingEvents();
    return c.json(restored);
  });

  app.get('/api/search', (c) => {
    const q = (c.req.query('q') ?? '').trim();
    if (!q) {
      return c.json({ claims: [], messages: [] });
    }
    const claims = deps.steward.recallClaims({ query: q, limit: 15 });
    const cleanTokens = q
      .replace(/[^\p{L}\p{N}_]+/gu, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 6)
      .map((t) => `"${t}"`)
      .join(' OR ');

    const messages = cleanTokens
      ? deps.db
          .prepare(
            `SELECT m.id, m.thread_id, m.role, m.content_json, m.created_at
             FROM messages_fts
             JOIN messages m ON m.id = messages_fts.message_id
             WHERE messages_fts MATCH ?
             LIMIT 15`,
          )
          .all(cleanTokens)
      : [];

    return c.json({ claims, messages });
  });

  app.get('/api/settings', (c) => {
    const state = deps.db.prepare('SELECT * FROM user_state WHERE id = 1').get();
    const themeMeta = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'theme_id'")
      .get() as { value: string } | undefined;
    return c.json({ user_state: state, theme_id: themeMeta?.value ?? 'cotton-paper' });
  });

  app.patch('/api/settings', async (c) => {
    const body = await parseJsonRequest(c, SettingsPatchSchema);
    const nowIso = new Date().toISOString();

    if (body.theme_id !== undefined && body.theme_id !== 'system' && !isThemeId(body.theme_id)) {
      throw new AiloraError('ERR_VALIDATION', `Unknown theme_id "${body.theme_id}"`);
    }

    if (body.custom_palette !== undefined) {
      const base = getThemeColors('cotton-paper');
      const merged: Record<string, string> = { ...base };
      for (const key of COLOR_TOKEN_KEYS) {
        if (body.custom_palette[key] !== undefined) {
          merged[key] = body.custom_palette[key];
        }
      }
      const audit = auditThemeContrast(merged as unknown as ThemeColorTokens);
      if (!audit.ok) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Custom DTCG palette failed WCAG 2.1 AA contrast validation',
          { details: { failures: audit.failures } },
        );
      }
    }

    withImmediateTx(deps.db, () => {
      if (body.focus_mode !== undefined) {
        deps.db
          .prepare('UPDATE user_state SET focus_mode = ?, updated_at = ? WHERE id = 1')
          .run(body.focus_mode, nowIso);
      }
      if (body.locale !== undefined) {
        deps.db
          .prepare('UPDATE user_state SET locale = ?, updated_at = ? WHERE id = 1')
          .run(body.locale, nowIso);
      }
      if (body.timezone !== undefined) {
        deps.db
          .prepare('UPDATE user_state SET timezone = ?, updated_at = ? WHERE id = 1')
          .run(body.timezone, nowIso);
      }
      if (body.memory_paused !== undefined) {
        deps.db
          .prepare('UPDATE user_state SET memory_paused = ?, updated_at = ? WHERE id = 1')
          .run(body.memory_paused ? 1 : 0, nowIso);
      }
      if (body.theme_id !== undefined) {
        deps.db
          .prepare(
            `INSERT INTO system_meta (key, value, updated_at) VALUES ('theme_id', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(body.theme_id, nowIso);
      }
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'user_state',
        entityId: '1',
        payload: { ...body },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, updated_at: nowIso });
  });

  app.get('/api/character', (c) => c.json(loadCharacterState(deps.db)));

  app.patch('/api/character', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          display_name: z.string().min(1).max(40).optional(),
          preset_id: z.enum(['companion', 'orb', 'cat', 'bot', 'fox', 'moon']).optional(),
          video_companion_enabled: z.boolean().optional(),
          style_note: z.string().max(400).optional(),
          locale: z.enum(['zh-CN', 'en-US']).optional(),
        })
        .strict(),
    );
    const updated = updateCharacterState(deps.db, body);
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.get('/api/models/config', (c) => {
    return c.json({
      ...deps.gateway.getVaultStatus(),
      catalog: deps.gateway.getCatalog(),
    });
  });

  app.post('/api/models/vault/unlock', async (c) => {
    const body = await parseJsonRequest(
      c,
      z.object({ master_key: z.string().min(16).max(512) }).strict(),
    );
    return c.json(deps.gateway.unlockOrInitializeVault(body.master_key));
  });

  app.put('/api/models/credentials', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          handle: CredentialHandleSchema,
          secret: z.string().min(1).max(2048),
        })
        .strict(),
    );
    const handles = deps.gateway.setCredential(body.handle, body.secret);
    return c.json({ ok: true, configured_handles: handles });
  });

  app.delete('/api/models/credentials/:alias', (c) => {
    const handle = CredentialHandleSchema.parse(`cred://${c.req.param('alias')}`);
    const deleted = deps.gateway.deleteCredential(handle);
    if (!deleted) {
      throw new AiloraError('ERR_NOT_FOUND', `Credential handle "${handle}" not found`);
    }
    return c.json({ ok: true, ...deps.gateway.getVaultStatus() });
  });

  app.put('/api/models/catalog', async (c) => {
    const body = await parseJsonRequest(c, z.object({ catalog: TierCatalogSchema }).strict());
    const saved = await deps.gateway.updateCatalog(
      body.catalog as Parameters<typeof deps.gateway.updateCatalog>[0],
    );
    return c.json({ ok: true, catalog: saved });
  });

  const routineScheduler = deps.scheduler ?? new RoutineScheduler(deps.db, deps.runStore);

  app.get('/api/routines', (c) => {
    const routines = deps.db.prepare('SELECT * FROM routines ORDER BY created_at DESC').all();
    return c.json({
      built_in_sops: BUILT_IN_SOPS.map((s) => ({
        sop_id: s.id,
        title_zh: s.titleZh,
        title_en: s.titleEn,
        description: s.spec.description,
      })),
      routines,
    });
  });

  app.post('/api/routines', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          title: z.string().min(1).max(100),
          cron_expr: z.string().min(3).max(64),
          sop_id: z.string().regex(/^sop\.[a-z0-9_]+(\.[a-z0-9_]+)+$/),
          misfire_policy: z.enum(['skip', 'run_once']).optional(),
        })
        .strict(),
    );
    const created = routineScheduler.registerRoutine({
      title: body.title,
      cronExpr: body.cron_expr,
      sopId: body.sop_id,
      misfirePolicy: body.misfire_policy,
    });
    return c.json(created, 201);
  });

  app.patch('/api/routines/:id', async (c) => {
    const body = await parseJsonRequest(c, z.object({ enabled: z.boolean() }).strict());
    const res = deps.db
      .prepare('UPDATE routines SET enabled = ? WHERE id = ?')
      .run(body.enabled ? 1 : 0, c.req.param('id'));
    if (res.changes === 0) {
      throw new AiloraError('ERR_NOT_FOUND', `Routine "${c.req.param('id')}" not found`);
    }
    return c.json(deps.db.prepare('SELECT * FROM routines WHERE id = ?').get(c.req.param('id')));
  });

  app.post('/api/routines/trigger', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          sop_id: z.enum(['sop.digest.daily', 'sop.review.weekly', 'sop.library.triage']),
          thread_id: z.string().min(1).optional(),
        })
        .strict(),
    );
    const sopMeta = BUILT_IN_SOPS.find((s) => s.id === body.sop_id);
    if (!sopMeta) {
      throw new AiloraError('ERR_NOT_FOUND', `SOP "${body.sop_id}" not found`);
    }
    const nowIso = new Date().toISOString();
    const spawned = deps.runStore.spawnRun(
      {
        schema_version: '1.0',
        idempotency_key: `manual:${body.sop_id}:${randomUUID()}`,
        trace_id: c.get('traceId'),
        thread_id: body.thread_id ?? 'thread_main',
        session_key: `ailora:sop:${body.sop_id}`,
        title: sopMeta.titleZh,
        intent: sopMeta.spec.description,
        acceptance_criteria: [],
        mode: 'sop',
        sop_id: body.sop_id,
        credential_scope: [],
        constraints: {
          max_rounds: Math.max(4, sopMeta.spec.steps.length + 2),
          max_cost_usd: sopMeta.spec.constraints.max_cost_usd,
          timeout_ms: sopMeta.spec.constraints.timeout_ms,
          durability: sopMeta.spec.constraints.durability,
        },
        input_refs: [],
      },
      nowIso,
    );
    deps.wsHub.flushPendingEvents();
    deps.onRunSpawned?.();
    return c.json({ run: spawned.run }, 201);
  });

  app.get('/api/backup/export', (c) => {
    const snapshotData = {
      threads: deps.db.prepare('SELECT * FROM threads').all(),
      messages: deps.db.prepare('SELECT * FROM messages').all(),
      sparks: deps.db.prepare('SELECT * FROM sparks').all(),
      goals: deps.db.prepare('SELECT * FROM goals').all(),
      boards: deps.db.prepare('SELECT * FROM boards').all(),
      claims: deps.db.prepare('SELECT * FROM claims').all(),
      identity_docs: deps.db.prepare('SELECT * FROM identity_docs').all(),
      routines: deps.db.prepare('SELECT * FROM routines').all(),
      character: loadCharacterState(deps.db),
    };
    const serialized = JSON.stringify(snapshotData);
    const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');
    return c.json({
      schema_version: '1.0',
      exported_at: new Date().toISOString(),
      sha256,
      note: 'Vault encryption keys and raw API secrets reside solely in vault/vault.enc and are excluded cleanly.',
      data: snapshotData,
    });
  });

  app.post('/api/backup/restore', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          schema_version: z.literal('1.0'),
          data: z
            .object({
              threads: z.array(z.record(z.unknown())).default([]),
              messages: z.array(z.record(z.unknown())).default([]),
              sparks: z.array(z.record(z.unknown())).default([]),
              goals: z.array(z.record(z.unknown())).default([]),
              boards: z.array(z.record(z.unknown())).default([]),
              claims: z.array(z.record(z.unknown())).default([]),
              identity_docs: z.array(z.record(z.unknown())).default([]),
            })
            .passthrough(),
        })
        .passthrough(),
    );

    const nowIso = new Date().toISOString();
    const threads = body.data.threads ?? [];
    const messages = body.data.messages ?? [];
    const boards = body.data.boards ?? [];
    const sparks = body.data.sparks ?? [];
    const goals = body.data.goals ?? [];
    const identityDocs = body.data.identity_docs ?? [];

    withImmediateTx(deps.db, () => {
      for (const t of threads) {
        deps.db
          .prepare(
            `INSERT INTO threads (id, kind, title, parent_thread_id, parent_message_id, pinned, archived_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at`,
          )
          .run(
            String(t['id']),
            String(t['kind'] ?? 'branch'),
            String(t['title'] ?? 'Restored Thread'),
            (t['parent_thread_id'] as string | null) ?? null,
            (t['parent_message_id'] as string | null) ?? null,
            Number(t['pinned'] ?? 0),
            (t['archived_at'] as string | null) ?? null,
            String(t['created_at'] ?? nowIso),
            String(t['updated_at'] ?? nowIso),
          );
      }
      for (const m of messages) {
        const msgId = String(m['id']);
        const threadId = String(m['thread_id'] ?? 'thread_main');
        const contentJson = String(m['content_json'] ?? '{}');
        deps.db
          .prepare(
            `INSERT INTO messages (id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO NOTHING`,
          )
          .run(
            msgId,
            threadId,
            String(m['role'] ?? 'ailora'),
            contentJson,
            (m['client_mutation_id'] as string | null) ?? null,
            (m['run_id'] as string | null) ?? null,
            Number(m['unread'] ?? 0),
            String(m['created_at'] ?? nowIso),
          );
        try {
          const parsed = JSON.parse(contentJson) as { text?: string };
          if (typeof parsed.text === 'string' && parsed.text.length > 0) {
            deps.db.prepare('DELETE FROM messages_fts WHERE message_id = ?').run(msgId);
            deps.db
              .prepare(
                'INSERT INTO messages_fts (message_id, thread_id, body_text) VALUES (?, ?, ?)',
              )
              .run(msgId, threadId, parsed.text);
          }
        } catch {
          // Ignore non-JSON body
        }
      }
      for (const b of boards) {
        deps.db
          .prepare(
            `INSERT INTO boards (id, slug, title, icon, kind, pinned_to_rail, sort_order, entry_library_item_id, config_json, archived_to_home_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET title = excluded.title, pinned_to_rail = excluded.pinned_to_rail, config_json = excluded.config_json, updated_at = excluded.updated_at`,
          )
          .run(
            String(b['id']),
            String(b['slug']),
            String(b['title']),
            String(b['icon'] ?? 'layout-grid'),
            String(b['kind'] ?? 'html_app'),
            Number(b['pinned_to_rail'] ?? 1),
            Number(b['sort_order'] ?? 0),
            null,
            String(b['config_json'] ?? '{}'),
            (b['archived_to_home_at'] as string | null) ?? null,
            String(b['created_at'] ?? nowIso),
            String(b['updated_at'] ?? nowIso),
          );
      }
      for (const s of sparks) {
        deps.db
          .prepare(
            `INSERT INTO sparks (id, content, source_thread_id, source_message_id, status, linked_goal_id, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO NOTHING`,
          )
          .run(
            String(s['id']),
            String(s['content']),
            (s['source_thread_id'] as string | null) ?? null,
            (s['source_message_id'] as string | null) ?? null,
            String(s['status'] ?? 'captured'),
            (s['linked_goal_id'] as string | null) ?? null,
            String(s['created_at'] ?? nowIso),
            String(s['updated_at'] ?? nowIso),
          );
      }
      for (const g of goals) {
        deps.db
          .prepare(
            `INSERT INTO goals (id, kind, parent_id, title, subtitle, routine_id, status, created_at, updated_at)
             VALUES (?, ?, NULL, ?, ?, NULL, ?, ?, ?)
             ON CONFLICT(id) DO NOTHING`,
          )
          .run(
            String(g['id']),
            String(g['kind'] ?? 'goal'),
            String(g['title']),
            (g['subtitle'] as string | null) ?? null,
            String(g['status'] ?? 'active'),
            String(g['created_at'] ?? nowIso),
            String(g['updated_at'] ?? nowIso),
          );
      }
      for (const doc of identityDocs) {
        deps.db
          .prepare(
            `INSERT INTO identity_docs (doc_key, content_md, sha256, version, last_edited_by, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(doc_key) DO UPDATE SET content_md = excluded.content_md, sha256 = excluded.sha256, version = excluded.version, updated_at = excluded.updated_at`,
          )
          .run(
            String(doc['doc_key']),
            String(doc['content_md']),
            String(doc['sha256']),
            Number(doc['version'] ?? 1),
            String(doc['last_edited_by'] ?? 'user'),
            String(doc['updated_at'] ?? nowIso),
          );
      }
      appendAuditLog(deps.db, {
        actor: 'user',
        plane: 'interaction',
        action: 'backup.restored',
        targetRef: 'workspace',
        metadata: { threads: threads.length, boards: boards.length },
        timestamp: nowIso,
      });
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'user_state',
        entityId: '1',
        payload: { restored_at: nowIso },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, restored_at: nowIso });
  });

  app.get('/api/usage/summary', (c) => {
    const since = c.req.query('since');
    return c.json({ items: deps.gateway.getUsageSummary(since) });
  });

  app.get('/api/sync/events', (c) => {
    const sinceRaw = c.req.query('since_seq') ?? '0';
    const sinceSeq = Number.parseInt(sinceRaw, 10);
    const events = deps.wsHub.readEventsSince(sinceSeq);
    return c.json({ items: events, next_seq: events.at(-1)?.seq ?? sinceSeq });
  });

  // Pre-upgrade WebSocket authentication & cursor validation (rejects ?token= cleanly with 401/403)
  app.use('/ws', async (c, next) => {
    const reqUrl = new URL(c.req.url, 'http://localhost');
    const session = deps.auth.authenticateWsUpgrade({
      url: reqUrl,
      bearerToken: getBearerToken(c.req.header('authorization')),
      cookieSessionToken: getCookie(c, SESSION_COOKIE_NAME),
      originHeader: c.req.header('origin'),
      hostHeader: c.req.header('host'),
      allowedOrigins: deps.allowedOrigins,
    });
    const sinceRaw = reqUrl.searchParams.get('since_seq') ?? '0';
    const sinceSeq = Number.parseInt(sinceRaw, 10);
    deps.wsHub.readEventsSince(sinceSeq, { limit: 1 });
    c.set('session', session);
    await next();
  });

  // Multiplexed WebSocket (/ws?since_seq=N)
  app.get(
    '/ws',
    upgradeWebSocket((c) => {
      const reqUrl = new URL(c.req.url, 'http://localhost');
      const session = c.get('session');
      const sinceRaw = reqUrl.searchParams.get('since_seq') ?? '0';
      const sinceSeq = Number.parseInt(sinceRaw, 10);

      let sinkRef: WsSendSink | null = null;
      return {
        onOpen(_evt, ws) {
          sinkRef = {
            get readyState() {
              return ws.readyState;
            },
            send(data: string) {
              ws.send(data);
            },
          };
          deps.wsHub.addClient(sinkRef);

          const catchup = deps.wsHub.readEventsSince(sinceSeq);
          for (const event of catchup) {
            ws.send(JSON.stringify({ kind: 'event', event }));
          }
          ws.send(
            JSON.stringify({
              kind: 'presence.state',
              state: 'idle',
              updated_at: new Date().toISOString(),
            }),
          );
          logger.info({ device_id: session.deviceId, since_seq: sinceSeq }, 'ws.connected');
        },
        onMessage(evt, ws) {
          const raw = typeof evt.data === 'string' ? evt.data : String(evt.data);
          try {
            const msg = safeJsonParse<{ type?: string }>(raw);
            if (msg.type === 'ping') {
              ws.send(JSON.stringify({ kind: 'pong', ts: Date.now() }));
            }
          } catch {
            // Ignore malformed client heartbeats cleanly
          }
        },
        onClose() {
          if (sinkRef) {
            deps.wsHub.removeClient(sinkRef);
            sinkRef = null;
          }
        },
        onError() {
          if (sinkRef) {
            deps.wsHub.removeClient(sinkRef);
            sinkRef = null;
          }
        },
      };
    }),
  );

  if (deps.staticDir && existsSync(deps.staticDir)) {
    const rootDir = resolve(deps.staticDir);
    const mimeByExt: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.webmanifest': 'application/manifest+json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.woff2': 'font/woff2',
      '.woff': 'font/woff',
      '.mp4': 'video/mp4',
    };

    app.get('*', (c, next) => {
      if (c.req.path.startsWith('/api/') || c.req.path === '/ws' || c.req.path === '/healthz') {
        return next();
      }
      if (c.req.path.includes('\0')) {
        return c.text('Bad Request', 400);
      }

      const rel = c.req.path.replace(/^\/+/, '');
      const candidate = resolve(rootDir, rel || 'index.html');
      if (candidate !== rootDir && !candidate.startsWith(rootDir + sep)) {
        return c.text('Forbidden', 403);
      }

      let fileToServe = candidate;
      if (!existsSync(fileToServe) || statSync(fileToServe).isDirectory()) {
        if (extname(c.req.path)) {
          return c.text('Not Found', 404);
        }
        const spaIndex = join(rootDir, 'index.html');
        if (!existsSync(spaIndex)) {
          return c.text('Not Found', 404);
        }
        fileToServe = spaIndex;
      }

      const ext = extname(fileToServe).toLowerCase();
      const mime = mimeByExt[ext] ?? 'application/octet-stream';
      const isIndexOrSw =
        fileToServe.endsWith(`${sep}index.html`) ||
        fileToServe.endsWith(`${sep}sw.js`) ||
        fileToServe.endsWith(`${sep}ws-worker.js`) ||
        fileToServe.endsWith(`${sep}manifest.webmanifest`) ||
        fileToServe.endsWith(`${sep}theme-init.js`);
      const bytes = readFileSync(fileToServe);

      return new Response(bytes, {
        status: 200,
        headers: {
          'content-type': mime,
          'cache-control': isIndexOrSw
            ? 'no-cache, no-store, must-revalidate'
            : 'public, max-age=31536000, immutable',
          'cross-origin-resource-policy': 'same-origin',
        },
      });
    });
  }

  return { app, injectWebSocket };
}
