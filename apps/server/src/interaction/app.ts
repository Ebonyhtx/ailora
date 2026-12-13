import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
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
import {
  ApiProtocolSchema,
  ModelStudioConfigSchema,
  ReasoningEffortSchema,
  TierCatalogSchema,
  type ModelGateway,
} from '../llm/index.js';
import { BUILT_IN_SOPS, RoutineScheduler, type RunStore } from '../orchestrator/index.js';
import {
  loadCharacterState,
  restoreDefaultCompanionAvatar,
  runNightlyHousekeeping,
  updateCharacterState,
  type AttentionTriageEngine,
  type IdentityAndMarkdownProjector,
  type IdentityDocKey,
  type MemorySteward,
} from '../steward/index.js';
import type { AuthAndPairingService, AuthenticatedSession } from './auth.js';
import { createAiloraLogger } from './logger.js';
import {
  buildRangedFileResponse,
  listSafeDirectory,
  readSafeFilePreview,
  resolveSafeDataPath,
  resolveUploadExt,
  writeLibraryFile,
} from './library-fs.js';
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
  readonly dataDir?: string | undefined;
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
    title: z.string().min(1).max(120).optional().default('新支线'),
    parent_thread_id: z.string().min(1).optional(),
    parent_message_id: z.string().min(1).optional(),
  })
  .strict();

const PostMessageSchema = z
  .object({
    text: z.string().max(32_000).default(''),
    attachments: z
      .array(z.object({ library_item_id: z.string().min(1).max(128) }).strict())
      .max(8)
      .optional(),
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

const CardResolveSchema = z
  .object({
    selected_value: z.string().max(500).optional(),
    selected_label: z.string().max(500).optional(),
    status: z.enum(['approved', 'denied']).default('approved'),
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
    font_scale: z.enum(['compact', 'comfortable', 'large']).optional(),
    quiet_hours_enabled: z.boolean().optional(),
    quiet_hours_start: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .optional(),
    quiet_hours_end: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .optional(),
    proactive_reminders_enabled: z.boolean().optional(),
    max_proactive_per_day: z.number().int().min(1).max(12).optional(),
  })
  .strict();

const ApprovalPolicyPatchSchema = z
  .object({
    web_fetch: z.enum(['auto', 'ask']).optional(),
    workspace_write: z.enum(['auto', 'ask']).optional(),
    sandbox_exec: z.enum(['ask', 'allow']).optional(),
    external_message: z.literal('always_ask').optional(),
    payment_and_delete: z.literal('always_once').optional(),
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
    state: z.record(z.unknown()).optional(),
    state_replace: z.boolean().optional(),
    delete_keys: z.array(z.string().min(1).max(200)).max(100).optional(),
  })
  .strict();

const GoalCreateSchema = z
  .object({
    title: z.string().min(1).max(160),
    subtitle: z.string().max(400).nullable().optional(),
    kind: z.enum(['tracker', 'goal']).default('goal'),
    parent_id: z.string().min(1).nullable().optional(),
    routine_id: z.string().min(1).nullable().optional(),
  })
  .strict();

const GoalPatchSchema = z
  .object({
    title: z.string().min(1).max(160).optional(),
    subtitle: z.string().max(400).nullable().optional(),
    status: z.enum(['active', 'done', 'archived']).optional(),
    routine_id: z.string().min(1).nullable().optional(),
  })
  .strict();

const QuickModelSetupSchema = z
  .object({
    provider: z.enum(['openai', 'anthropic', 'google', 'openai_compatible']),
    api_key: z.string().max(2048).optional(),
    model_id: z.string().min(1).max(160),
    base_url: z.string().max(512).optional(),
    allow_private_host: z.boolean().optional(),
    api_protocol: ApiProtocolSchema.optional(),
    reasoning_effort: ReasoningEffortSchema.optional(),
  })
  .strict();

const StudioSaveSchema = z
  .object({
    studio: ModelStudioConfigSchema,
    inline_secrets: z.record(z.string(), z.string().max(2048)).optional(),
  })
  .strict();

const TestModelRequestSchema = z
  .object({
    profile_id: z.string().min(1).max(64).optional(),
    provider: z.enum(['openai', 'anthropic', 'google', 'openai_compatible']).optional(),
    api_protocol: ApiProtocolSchema.optional(),
    model_id: z.string().min(1).max(160).optional(),
    credential_handle: CredentialHandleSchema.optional(),
    api_key: z.string().max(2048).optional(),
    base_url: z.string().max(512).optional(),
    allow_private_host: z.boolean().optional(),
    reasoning_effort: ReasoningEffortSchema.optional(),
  })
  .strict();

const UiPrefsSchema = z
  .object({
    font_scale: z.enum(['compact', 'comfortable', 'large']).default('comfortable'),
    quiet_hours_enabled: z.boolean().default(true),
    quiet_hours_start: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .default('23:00'),
    quiet_hours_end: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .default('07:30'),
    proactive_reminders_enabled: z.boolean().default(true),
    max_proactive_per_day: z.number().int().min(1).max(12).default(3),
  })
  .strict();

interface ApprovalPolicyState {
  readonly web_fetch: 'auto' | 'ask';
  readonly workspace_write: 'auto' | 'ask';
  readonly sandbox_exec: 'ask' | 'allow';
  readonly external_message: 'always_ask';
  readonly payment_and_delete: 'always_once';
}

const DEFAULT_APPROVAL_POLICY: ApprovalPolicyState = {
  web_fetch: 'auto',
  workspace_write: 'auto',
  sandbox_exec: 'ask',
  external_message: 'always_ask',
  payment_and_delete: 'always_once',
};

function loadApprovalPolicy(db: DatabaseSync): ApprovalPolicyState {
  const row = db.prepare("SELECT value FROM system_meta WHERE key = 'approval_policy_v1'").get() as
    { value: string } | undefined;
  if (!row) return DEFAULT_APPROVAL_POLICY;
  const parsed = safeJsonParse<Partial<ApprovalPolicyState>>(row.value);
  return {
    web_fetch: parsed.web_fetch === 'ask' ? 'ask' : 'auto',
    workspace_write: parsed.workspace_write === 'ask' ? 'ask' : 'auto',
    sandbox_exec: parsed.sandbox_exec === 'allow' ? 'allow' : 'ask',
    external_message: 'always_ask',
    payment_and_delete: 'always_once',
  };
}

const RollbackBodySchema = z
  .object({
    claim_id: z.string().min(1),
    target_version: z.number().int().positive(),
    reason: z.string().max(240).optional(),
  })
  .strict();

async function parseJsonRequest<S extends z.ZodTypeAny>(
  c: { req: { text(): Promise<string> } },
  schema: S,
): Promise<z.output<S>> {
  const raw = await c.req.text();
  const parsed = safeJsonParse<unknown>(raw || '{}');
  const validated = schema.safeParse(parsed);
  if (!validated.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid request payload', {
      details: { issues: validated.error.issues },
    });
  }
  return validated.data;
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
  const workspaceDataDir = deps.dataDir
    ? resolve(deps.dataDir)
    : mkdtempSync(join(tmpdir(), 'ailora-app-data-'));
  mkdirSync(workspaceDataDir, { recursive: true });
  deps.router.setRuntimeContext({ dataDir: workspaceDataDir, projector: deps.projector });
  const app = new Hono<HonoEnv>();
  const { upgradeWebSocket, injectWebSocket } = createNodeWebSocket({ app });

  app.use('*', async (c, next) => {
    const traceId = c.req.header('x-trace-id') ?? `tr_${randomUUID()}`;
    c.set('traceId', traceId);
    const start = performance.now();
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
      duration_ms: Math.max(0, Math.round(performance.now() - start)),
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
    const includeArchived = c.req.query('include_archived') === '1';
    const sql = includeArchived
      ? `SELECT * FROM threads
         ORDER BY CASE kind WHEN 'main' THEN 0 ELSE 1 END, (archived_at IS NOT NULL) ASC, pinned DESC, updated_at DESC`
      : `SELECT * FROM threads
         WHERE archived_at IS NULL
         ORDER BY CASE kind WHEN 'main' THEN 0 ELSE 1 END, pinned DESC, updated_at DESC`;
    const rows = deps.db.prepare(sql).all();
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
      const nowIso = new Date().toISOString();
      deps.db.prepare('DELETE FROM messages_fts WHERE thread_id = ?').run(id);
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

  app.get('/api/threads/:id/messages', (c) => {
    const id = c.req.param('id');
    const threadRow = deps.db.prepare('SELECT id FROM threads WHERE id = ?').get(id) as
      { id: string } | undefined;
    if (!threadRow) {
      throw new AiloraError('ERR_NOT_FOUND', `Thread "${id}" not found`);
    }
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
      active_stream: deps.router.getActiveStreamSnapshot(id),
    });
  });

  app.post('/api/threads/:id/messages', async (c) => {
    const body = await parseJsonRequest(c, PostMessageSchema);
    const outcome = await deps.router.handleUserTurn({
      threadId: c.req.param('id'),
      text: body.text,
      attachments: body.attachments,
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

  app.get('/api/requests', (c) => {
    const nowMs = Date.now();
    const approvalRows = deps.db
      .prepare(
        `SELECT a.*, m.thread_id
         FROM approvals a
         LEFT JOIN messages m ON m.id = a.card_message_id
         ORDER BY a.created_at DESC
         LIMIT 100`,
      )
      .all() as Array<{
      id: string;
      run_id: string;
      card_message_id: string;
      thread_id: string | null;
      connector: string;
      destination: string;
      impact_summary: string;
      risk_tier: 'low' | 'medium' | 'high';
      scope: 'once' | 'run' | 'always';
      status: 'pending' | 'approved' | 'denied' | 'expired';
      expires_at: string | null;
      created_at: string;
    }>;

    const cardRows = deps.db
      .prepare(
        `SELECT m.id, m.thread_id, m.content_json, m.created_at
         FROM messages m
         JOIN threads t ON t.id = m.thread_id
         WHERE m.role = 'card'
         ORDER BY m.created_at DESC
         LIMIT 100`,
      )
      .all() as Array<{
      id: string;
      thread_id: string;
      content_json: string;
      created_at: string;
    }>;

    const approvalMsgIds = new Set(approvalRows.map((a) => a.card_message_id));
    const unified: Array<Record<string, unknown>> = approvalRows.map((a) => ({
      id: a.id,
      source_kind: 'approval',
      title: a.impact_summary,
      subtitle: `${a.connector} · ${a.destination}`,
      status:
        a.status === 'pending' && a.expires_at && Date.parse(a.expires_at) <= nowMs
          ? 'expired'
          : a.status,
      thread_id: a.thread_id ?? 'thread_main',
      message_id: a.card_message_id,
      approval_id: a.id,
      risk_tier: a.risk_tier,
      expires_at: a.expires_at,
      created_at: a.created_at,
    }));

    for (const msg of cardRows) {
      if (approvalMsgIds.has(msg.id)) continue;
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(msg.content_json) as Record<string, unknown>;
      } catch {
        // Ignore unparseable card payload
      }
      const rawStatus = typeof parsed['status'] === 'string' ? parsed['status'] : 'pending';
      const expiresAt = typeof parsed['expires_at'] === 'string' ? parsed['expires_at'] : null;
      const effectiveStatus =
        rawStatus === 'pending' && expiresAt && Date.parse(expiresAt) <= nowMs
          ? 'expired'
          : rawStatus === 'resolved'
            ? 'approved'
            : rawStatus;

      unified.push({
        id: msg.id,
        source_kind: 'card',
        title:
          (typeof parsed['title'] === 'string' && parsed['title']) ||
          (typeof parsed['prompt'] === 'string' && parsed['prompt']) ||
          '轻声确认',
        subtitle: typeof parsed['prompt'] === 'string' ? parsed['prompt'] : '',
        status: effectiveStatus,
        thread_id: msg.thread_id,
        message_id: msg.id,
        expires_at: expiresAt,
        created_at: msg.created_at,
      });
    }

    unified.sort((a, b) =>
      String(b['created_at'] ?? '').localeCompare(String(a['created_at'] ?? '')),
    );
    return c.json({ items: unified });
  });

  app.post('/api/approvals/:id/decide', async (c) => {
    const body = await parseJsonRequest(c, ApprovalDecisionInputSchema);
    const updated = deps.approvalGate.decideApproval(c.req.param('id'), body);
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.post('/api/approvals/:id/revoke', (c) => {
    const session = c.get('session');
    const updated = deps.approvalGate.revokeApproval(
      c.req.param('id'),
      session?.deviceId ?? 'user',
    );
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.get('/api/approval-policy', (c) => c.json(loadApprovalPolicy(deps.db)));

  app.patch('/api/approval-policy', async (c) => {
    const body = await parseJsonRequest(c, ApprovalPolicyPatchSchema);
    const cur = loadApprovalPolicy(deps.db);
    const next: ApprovalPolicyState = {
      web_fetch: body.web_fetch ?? cur.web_fetch,
      workspace_write: body.workspace_write ?? cur.workspace_write,
      sandbox_exec: body.sandbox_exec ?? cur.sandbox_exec,
      external_message: 'always_ask',
      payment_and_delete: 'always_once',
    };
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO system_meta (key, value, updated_at) VALUES ('approval_policy_v1', ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run(JSON.stringify(next), nowIso);
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'approval',
        action: 'approval.policy.updated',
        targetRef: 'approval_policy_v1',
        metadata: { ...next },
        timestamp: nowIso,
      });
    });
    return c.json(next);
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

  app.post('/api/cards/:id/resolve', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, CardResolveSchema);
    const row = deps.db
      .prepare('SELECT id, thread_id, role, content_json FROM messages WHERE id = ?')
      .get(id) as
      | {
          id: string;
          thread_id: string;
          role: string;
          content_json: string;
        }
      | undefined;
    if (!row || row.role !== 'card') {
      throw new AiloraError('ERR_NOT_FOUND', `Card "${id}" not found`);
    }
    const linkedApproval = deps.db
      .prepare('SELECT id FROM approvals WHERE card_message_id = ?')
      .get(id) as { id: string } | undefined;
    if (linkedApproval) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Approval requests must be resolved through /api/approvals/:id/decide',
      );
    }

    const nowIso = new Date().toISOString();
    let current: Record<string, unknown> = {};
    try {
      const parsed = safeJsonParse(row.content_json, z.record(z.unknown()));
      current = parsed;
    } catch {
      current = {};
    }
    const updatedContent = {
      ...current,
      status: body.status,
      ...(body.selected_value !== undefined ? { selected_value: body.selected_value } : {}),
      ...(body.selected_label !== undefined ? { selected_label: body.selected_label } : {}),
      resolved_at: nowIso,
    };

    withImmediateTx(deps.db, () => {
      deps.db
        .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
        .run(JSON.stringify(updatedContent), id);
      appendEventLog(deps.db, {
        eventType: 'card.updated',
        entityType: 'card',
        entityId: id,
        payload: {
          card_id: id,
          thread_id: row.thread_id,
          status: body.status,
        },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, id, thread_id: row.thread_id, status: body.status });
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

  app.post('/api/goals', async (c) => {
    const body = await parseJsonRequest(c, GoalCreateSchema);
    const id = `gol_${randomUUID()}`;
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO goals (id, kind, parent_id, title, subtitle, routine_id, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(
          id,
          body.kind ?? 'goal',
          body.parent_id ?? null,
          body.title.trim(),
          body.subtitle ?? null,
          body.routine_id ?? null,
          nowIso,
          nowIso,
        );
      appendEventLog(deps.db, {
        eventType: 'goal.updated',
        entityType: 'goal',
        entityId: id,
        payload: { goal_id: id, title: body.title.trim(), parent_id: body.parent_id ?? null },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(deps.db.prepare('SELECT * FROM goals WHERE id = ?').get(id), 201);
  });

  app.patch('/api/goals/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, GoalPatchSchema);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const existing = deps.db.prepare('SELECT id FROM goals WHERE id = ?').get(id);
      if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Goal "${id}" not found`);
      if (body.title !== undefined) {
        deps.db
          .prepare('UPDATE goals SET title = ?, updated_at = ? WHERE id = ?')
          .run(body.title.trim(), nowIso, id);
      }
      if (body.subtitle !== undefined) {
        deps.db
          .prepare('UPDATE goals SET subtitle = ?, updated_at = ? WHERE id = ?')
          .run(body.subtitle, nowIso, id);
      }
      if (body.status !== undefined) {
        deps.db
          .prepare('UPDATE goals SET status = ?, updated_at = ? WHERE id = ?')
          .run(body.status, nowIso, id);
      }
      if (body.routine_id !== undefined) {
        deps.db
          .prepare('UPDATE goals SET routine_id = ?, updated_at = ? WHERE id = ?')
          .run(body.routine_id, nowIso, id);
      }
      appendEventLog(deps.db, {
        eventType: 'goal.updated',
        entityType: 'goal',
        entityId: id,
        payload: { goal_id: id },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(deps.db.prepare('SELECT * FROM goals WHERE id = ?').get(id));
  });

  app.delete('/api/goals/:id', (c) => {
    const id = c.req.param('id');
    withImmediateTx(deps.db, () => {
      const res = deps.db.prepare('DELETE FROM goals WHERE id = ?').run(id);
      if (res.changes === 0) throw new AiloraError('ERR_NOT_FOUND', `Goal "${id}" not found`);
      appendEventLog(deps.db, {
        eventType: 'goal.updated',
        entityType: 'goal',
        entityId: id,
        payload: { goal_id: id },
        isTombstone: true,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true });
  });

  app.get('/api/goals/:id/detail', (c) => {
    const id = c.req.param('id');
    const goal = deps.db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as
      { id: string; title: string; routine_id: string | null } | undefined;
    if (!goal) throw new AiloraError('ERR_NOT_FOUND', `Goal "${id}" not found`);

    const subgoals = deps.db
      .prepare('SELECT * FROM goals WHERE parent_id = ? ORDER BY created_at ASC')
      .all(id);
    const allRoutines = deps.db
      .prepare('SELECT * FROM routines ORDER BY created_at DESC')
      .all() as Array<{ id: string; title: string; config_json: string }>;
    const linkedRoutines = allRoutines.filter(
      (r) =>
        (goal.routine_id && r.id === goal.routine_id) ||
        r.config_json.includes(id) ||
        r.title.includes(goal.title),
    );
    const recentRuns = deps.db
      .prepare('SELECT id, title, status, updated_at FROM runs ORDER BY created_at DESC LIMIT 30')
      .all() as Array<{ id: string; title: string; status: string; updated_at: string }>;
    const activity = recentRuns
      .filter(
        (r) =>
          r.title.includes(goal.title) || linkedRoutines.some((rt) => r.title.includes(rt.title)),
      )
      .slice(0, 12)
      .map((r) => ({
        id: r.id,
        kind: 'run',
        summary: r.title,
        status: r.status,
        created_at: r.updated_at,
      }));

    return c.json({ goal, subgoals, routines: linkedRoutines, activity });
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
      const row = deps.db.prepare('SELECT id, config_json FROM boards WHERE id = ?').get(id) as
        { id: string; config_json: string } | undefined;
      if (!row) throw new AiloraError('ERR_NOT_FOUND', `Board "${id}" not found`);
      if (body.title !== undefined) {
        deps.db
          .prepare('UPDATE boards SET title = ?, updated_at = ? WHERE id = ?')
          .run(body.title, nowIso, id);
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
        let prevCfg: Record<string, unknown> = {};
        try {
          prevCfg = JSON.parse(row.config_json) as Record<string, unknown>;
        } catch {
          prevCfg = {};
        }
        const prevState =
          prevCfg['state'] && typeof prevCfg['state'] === 'object'
            ? (prevCfg['state'] as Record<string, unknown>)
            : {};
        const mergedState: Record<string, unknown> = body.state_replace ? {} : { ...prevState };
        if (body.state) {
          for (const [k, v] of Object.entries(body.state)) {
            if (v !== undefined) {
              mergedState[k] = v;
            }
          }
        }
        if (body.delete_keys) {
          for (const k of body.delete_keys) {
            delete mergedState[k];
          }
        }
        if (Buffer.byteLength(JSON.stringify(mergedState), 'utf8') > 512 * 1024) {
          throw new AiloraError('ERR_VALIDATION', 'Board state exceeds 512 KB storage budget');
        }
        const nextCfg = { ...prevCfg, state: mergedState };
        deps.db
          .prepare('UPDATE boards SET config_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(nextCfg), nowIso, id);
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
      .prepare('SELECT * FROM boards ORDER BY pinned_to_rail DESC, sort_order ASC, created_at ASC')
      .all();
    return c.json({ items: rows });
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

    writeLibraryFile(workspaceDataDir, storagePath, bytes);
    withImmediateTx(deps.db, () => {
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

  app.get('/api/library/:id/raw', (c) => {
    const id = c.req.param('id');
    const item = deps.db
      .prepare('SELECT * FROM library_items WHERE id = ? AND deleted_at IS NULL')
      .get(id) as
      | { id: string; mime_type: string; storage_path: string; source_run_id: string | null }
      | undefined;
    if (!item) throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);

    const safe = resolveSafeDataPath(workspaceDataDir, item.storage_path);
    if (existsSync(safe.absPath) && statSync(safe.absPath).isFile()) {
      return buildRangedFileResponse(safe.absPath, item.mime_type, c.req.header('range'));
    }

    // Fallback for deliverables created by SOP runs where content lives in a board or assistant message
    const board = deps.db
      .prepare('SELECT config_json FROM boards WHERE entry_library_item_id = ?')
      .get(id) as { config_json: string } | undefined;
    if (board) {
      try {
        const cfg = JSON.parse(board.config_json) as { html?: string };
        if (typeof cfg.html === 'string') {
          return new Response(cfg.html, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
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
              headers: { 'content-type': 'text/markdown; charset=utf-8' },
            });
          }
        } catch {
          // Ignore invalid JSON
        }
      }
    }

    return new Response('', {
      status: 200,
      headers: { 'content-type': item.mime_type || 'text/plain; charset=utf-8' },
    });
  });

  app.put('/api/library/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(
      c,
      z
        .object({
          title: z.string().min(1).max(200).optional(),
          content_text: z.string().max(4_000_000).optional(),
        })
        .strict(),
    );
    const existing = deps.db
      .prepare('SELECT * FROM library_items WHERE id = ? AND deleted_at IS NULL')
      .get(id) as
      | { id: string; title: string; storage_path: string; bytes: number; content_hash: string }
      | undefined;
    if (!existing) throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);

    const nowIso = new Date().toISOString();
    let nextBytes = existing.bytes;
    let nextHash = existing.content_hash;
    if (body.content_text !== undefined) {
      const buf = Buffer.from(body.content_text, 'utf8');
      writeLibraryFile(workspaceDataDir, existing.storage_path, buf);
      nextBytes = buf.byteLength;
      nextHash = createHash('sha256').update(buf).digest('hex');
    }

    withImmediateTx(deps.db, () => {
      deps.db
        .prepare('UPDATE library_items SET title = ?, bytes = ?, content_hash = ? WHERE id = ?')
        .run(body.title?.trim() ?? existing.title, nextBytes, nextHash, id);
      appendEventLog(deps.db, {
        eventType: 'library.updated',
        entityType: 'library_item',
        entityId: id,
        payload: { id },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json(deps.db.prepare('SELECT * FROM library_items WHERE id = ?').get(id));
  });

  app.delete('/api/library/:id', (c) => {
    const id = c.req.param('id');
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const res = deps.db
        .prepare('UPDATE library_items SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
        .run(nowIso, id);
      if (res.changes === 0) {
        throw new AiloraError('ERR_NOT_FOUND', `Collection item "${id}" not found`);
      }
      appendEventLog(deps.db, {
        eventType: 'library.updated',
        entityType: 'library_item',
        entityId: id,
        payload: { id },
        isTombstone: true,
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true });
  });

  app.get('/api/fs/tree', (c) => {
    const reqPath = c.req.query('path') ?? '/';
    const listing = listSafeDirectory(workspaceDataDir, reqPath);
    return c.json({ root_label: 'ailora-device', ...listing });
  });

  app.get('/api/fs/read', (c) => {
    const reqPath = c.req.query('path') ?? '';
    if (!reqPath) throw new AiloraError('ERR_VALIDATION', 'Query param "path" is required');
    return c.json(readSafeFilePreview(workspaceDataDir, reqPath));
  });

  app.get('/api/fs/raw', (c) => {
    const reqPath = c.req.query('path') ?? '';
    if (!reqPath) throw new AiloraError('ERR_VALIDATION', 'Query param "path" is required');
    const preview = readSafeFilePreview(workspaceDataDir, reqPath);
    const { absPath } = resolveSafeDataPath(workspaceDataDir, reqPath);
    return buildRangedFileResponse(absPath, preview.mime_type, c.req.header('range'));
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
    const escapedLike = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

    const claimCandidates = deps.steward.recallClaims({ query: q, limit: 15 });
    const likeClaimRows = deps.db
      .prepare(
        `SELECT * FROM claims
         WHERE status = 'active'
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
        entry.claim.text.toLowerCase().includes(q.toLowerCase()) ||
        entry.claim.source_quote.toLowerCase().includes(q.toLowerCase()) ||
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
        `SELECT id, thread_id, role, content_json, created_at
         FROM messages
         WHERE role IN ('user', 'ailora')
           AND content_json LIKE ? ESCAPE '\\'
         ORDER BY created_at DESC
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

    return c.json({
      claims: claims.slice(0, 15),
      messages: Array.from(msgMap.values()).slice(0, 15),
    });
  });

  app.get('/api/settings', (c) => {
    const state = deps.db.prepare('SELECT * FROM user_state WHERE id = 1').get();
    const themeMeta = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'theme_id'")
      .get() as { value: string } | undefined;
    const prefsRow = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'")
      .get() as { value: string } | undefined;
    const uiPrefs = prefsRow
      ? (() => {
          try {
            return UiPrefsSchema.parse(JSON.parse(prefsRow.value));
          } catch {
            return UiPrefsSchema.parse({});
          }
        })()
      : UiPrefsSchema.parse({});
    return c.json({
      user_state: state,
      theme_id: themeMeta?.value ?? 'cotton-paper',
      ui_prefs: uiPrefs,
    });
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

    const prefsRow = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'")
      .get() as { value: string } | undefined;
    const currentPrefs = prefsRow
      ? (() => {
          try {
            return UiPrefsSchema.parse(JSON.parse(prefsRow.value));
          } catch {
            return UiPrefsSchema.parse({});
          }
        })()
      : UiPrefsSchema.parse({});

    const nextPrefs = UiPrefsSchema.parse({
      ...currentPrefs,
      ...(body.font_scale !== undefined ? { font_scale: body.font_scale } : {}),
      ...(body.quiet_hours_enabled !== undefined
        ? { quiet_hours_enabled: body.quiet_hours_enabled }
        : {}),
      ...(body.quiet_hours_start !== undefined
        ? { quiet_hours_start: body.quiet_hours_start }
        : {}),
      ...(body.quiet_hours_end !== undefined ? { quiet_hours_end: body.quiet_hours_end } : {}),
      ...(body.proactive_reminders_enabled !== undefined
        ? { proactive_reminders_enabled: body.proactive_reminders_enabled }
        : {}),
      ...(body.max_proactive_per_day !== undefined
        ? { max_proactive_per_day: body.max_proactive_per_day }
        : {}),
    });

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
      if (
        body.font_scale !== undefined ||
        body.quiet_hours_enabled !== undefined ||
        body.quiet_hours_start !== undefined ||
        body.quiet_hours_end !== undefined ||
        body.proactive_reminders_enabled !== undefined ||
        body.max_proactive_per_day !== undefined
      ) {
        deps.db
          .prepare(
            `INSERT INTO system_meta (key, value, updated_at) VALUES ('ui_prefs_v1', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(JSON.stringify(nextPrefs), nowIso);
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
    return c.json({ ok: true, updated_at: nowIso, ui_prefs: nextPrefs });
  });

  app.get('/api/character', (c) => c.json(loadCharacterState(deps.db)));

  app.get('/api/character/avatar/:packId/:filename', (c) => {
    const packId = c.req.param('packId');
    const filename = c.req.param('filename');
    if (
      !/^[a-z0-9_-]{1,36}$/i.test(packId) ||
      !/^[a-z0-9_.-]+\.(?:png|jpg|jpeg|webp|mp4|webm|svg)$/i.test(filename)
    ) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid avatar asset path');
    }
    const safe = resolveSafeDataPath(workspaceDataDir, `library/avatars/${packId}/${filename}`);
    if (!existsSync(safe.absPath) || !statSync(safe.absPath).isFile()) {
      throw new AiloraError('ERR_NOT_FOUND', 'Avatar asset not found');
    }
    const lower = filename.toLowerCase();
    if (lower.endsWith('.svg')) {
      const svgBytes = readFileSync(safe.absPath);
      return new Response(svgBytes, {
        status: 200,
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          'cache-control': 'no-cache',
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
          'x-content-type-options': 'nosniff',
        },
      });
    }
    const mimeMap: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
    };
    const ext = extname(lower);
    return buildRangedFileResponse(
      safe.absPath,
      mimeMap[ext] ?? 'application/octet-stream',
      c.req.header('range'),
    );
  });

  app.patch('/api/character', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          display_name: z.string().min(1).max(40).optional(),
          preset_id: z.enum(['companion', 'orb', 'cat', 'bot', 'fox', 'moon']).optional(),
          restore_default_avatar: z.boolean().optional(),
          video_companion_enabled: z.boolean().optional(),
          style_note: z.string().max(400).optional(),
          locale: z.enum(['zh-CN', 'en-US']).optional(),
        })
        .strict(),
    );
    let updated = loadCharacterState(deps.db);
    if (body.restore_default_avatar) {
      updated = restoreDefaultCompanionAvatar(deps.db);
    }
    if (
      body.display_name !== undefined ||
      body.preset_id !== undefined ||
      body.video_companion_enabled !== undefined ||
      body.style_note !== undefined ||
      body.locale !== undefined
    ) {
      updated = updateCharacterState(deps.db, body);
    }
    if (body.display_name !== undefined) {
      deps.projector.syncThreeIdentityDocs({ displayName: body.display_name });
    }
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  const ensureVaultUnlocked = () => {
    if (!deps.gateway.getVaultStatus().vault_unlocked) {
      const localSealPath = join(workspaceDataDir, 'vault', '.local-seal.key');
      mkdirSync(join(workspaceDataDir, 'vault'), { recursive: true });
      const sealKey = existsSync(localSealPath)
        ? readFileSync(localSealPath, 'utf8').trim()
        : randomUUID() + randomUUID();
      if (!existsSync(localSealPath)) {
        writeFileSync(localSealPath, `${sealKey}\n`, { encoding: 'utf8', mode: 0o600 });
      }
      deps.gateway.unlockOrInitializeVault(sealKey);
    }
  };

  app.get('/api/models/config', (c) => {
    return c.json({
      ...deps.gateway.getVaultStatus(),
      catalog: deps.gateway.getCatalog(),
      studio: deps.gateway.getStudioConfig(),
    });
  });

  app.get('/api/vault/credentials', (c) => {
    const status = deps.gateway.getVaultStatus();
    const studio = deps.gateway.getStudioConfig();
    const studioHandles = new Set(studio.profiles.map((p) => p.credentialHandle));
    if (studio.mediaGeneration?.credentialHandle) {
      studioHandles.add(studio.mediaGeneration.credentialHandle);
    }
    const KNOWN_MODEL_ALIASES = new Set(['openai', 'anthropic', 'google', 'custom', 'media_gen']);
    return c.json({
      vault_unlocked: status.vault_unlocked,
      items: status.configured_handles.map((handle) => {
        const alias = handle.replace(/^cred:\/\//, '');
        const isModel =
          handle.startsWith('cred://prof_') ||
          KNOWN_MODEL_ALIASES.has(alias) ||
          studioHandles.has(handle);
        return {
          handle,
          alias,
          kind: isModel ? ('model' as const) : ('custom' as const),
        };
      }),
    });
  });

  app.post('/api/steward/housekeeping', (c) => {
    const report = runNightlyHousekeeping({ db: deps.db, dataDir: workspaceDataDir });
    deps.projector.syncThreeIdentityDocs({
      displayName: loadCharacterState(deps.db).character.display_name,
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, report });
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
    return c.json({ ok: true, catalog: saved, studio: deps.gateway.getStudioConfig() });
  });

  app.put('/api/models/studio', async (c) => {
    const body = await parseJsonRequest(c, StudioSaveSchema);
    ensureVaultUnlocked();
    if (body.inline_secrets) {
      for (const [handle, secret] of Object.entries(body.inline_secrets)) {
        const clean = secret.trim();
        if (clean) {
          deps.gateway.setCredential(handle, clean);
        }
      }
    }
    const saved = await deps.gateway.updateStudioConfig(body.studio);
    return c.json({
      ok: true,
      ...deps.gateway.getVaultStatus(),
      catalog: saved.catalog,
      studio: saved.studio,
    });
  });

  app.post('/api/models/quick-setup', async (c) => {
    const body = await parseJsonRequest(c, QuickModelSetupSchema);
    const credHandle =
      body.provider === 'openai'
        ? 'cred://openai'
        : body.provider === 'anthropic'
          ? 'cred://anthropic'
          : body.provider === 'google'
            ? 'cred://google'
            : 'cred://custom';

    ensureVaultUnlocked();

    if (body.api_key && body.api_key.trim().length > 0) {
      deps.gateway.setCredential(credHandle, body.api_key.trim());
    } else if (body.base_url && body.allow_private_host) {
      if (!deps.gateway.getVaultStatus().configured_handles.includes(credHandle)) {
        deps.gateway.setCredential(credHandle, 'local-ollama');
      }
    }

    const baseUrl = body.base_url?.trim() ? body.base_url.trim() : undefined;
    const candidate = {
      provider: body.provider,
      modelId: body.model_id.trim(),
      credentialHandle: credHandle,
      ...(baseUrl ? { baseUrl } : {}),
      ...(body.allow_private_host ? { allowPrivateHost: true } : {}),
      ...(body.api_protocol !== undefined ? { apiProtocol: body.api_protocol } : {}),
      ...(body.reasoning_effort !== undefined ? { reasoningEffort: body.reasoning_effort } : {}),
      inputCostPer1M: 1.0,
      outputCostPer1M: 4.0,
    };
    const nextCatalog = {
      ...deps.gateway.getCatalog(),
      balanced: [candidate],
      fast_cheap: [candidate],
      deep: [candidate],
    };
    const saved = await deps.gateway.updateCatalog(nextCatalog);
    return c.json({
      ok: true,
      ...deps.gateway.getVaultStatus(),
      catalog: saved,
      studio: deps.gateway.getStudioConfig(),
    });
  });

  app.post('/api/models/test', async (c) => {
    const raw = await c.req.text();
    const parsedBody = raw.trim()
      ? safeJsonParse(raw, TestModelRequestSchema)
      : TestModelRequestSchema.parse({});
    const result = await deps.gateway.testConnection(
      {
        profileId: parsedBody.profile_id,
        provider: parsedBody.provider,
        apiProtocol: parsedBody.api_protocol,
        modelId: parsedBody.model_id,
        credentialHandle: parsedBody.credential_handle,
        apiKey: parsedBody.api_key,
        baseUrl: parsedBody.base_url,
        allowPrivateHost: parsedBody.allow_private_host,
        reasoningEffort: parsedBody.reasoning_effort,
      },
      c.get('traceId'),
    );
    return c.json(result);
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
    const rawLibRows = deps.db
      .prepare('SELECT * FROM library_items WHERE deleted_at IS NULL')
      .all() as Array<Record<string, unknown>>;
    const libraryWithContent = rawLibRows.map((row) => {
      const storagePath = typeof row['storage_path'] === 'string' ? row['storage_path'] : '';
      let contentB64: string | undefined;
      if (storagePath) {
        try {
          const safe = resolveSafeDataPath(workspaceDataDir, storagePath);
          if (existsSync(safe.absPath)) {
            const st = statSync(safe.absPath);
            if (st.isFile() && st.size <= 256 * 1024) {
              contentB64 = readFileSync(safe.absPath).toString('base64');
            }
          }
        } catch {
          // Skip missing or non-regular files cleanly
        }
      }
      return contentB64 !== undefined ? { ...row, content_b64: contentB64 } : row;
    });

    const themeMeta = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'theme_id'")
      .get() as { value: string } | undefined;
    const prefsRow = deps.db
      .prepare("SELECT value FROM system_meta WHERE key = 'ui_prefs_v1'")
      .get() as { value: string } | undefined;

    const snapshotData = {
      threads: deps.db.prepare('SELECT * FROM threads').all(),
      messages: deps.db.prepare('SELECT * FROM messages').all(),
      sparks: deps.db.prepare('SELECT * FROM sparks').all(),
      goals: deps.db.prepare('SELECT * FROM goals').all(),
      boards: deps.db.prepare('SELECT * FROM boards').all(),
      library_items: libraryWithContent,
      claims: deps.db.prepare('SELECT * FROM claims').all(),
      identity_docs: deps.db.prepare('SELECT * FROM identity_docs').all(),
      routines: deps.db.prepare('SELECT * FROM routines').all(),
      character: loadCharacterState(deps.db),
      theme_id: themeMeta?.value ?? 'cotton-paper',
      ui_prefs: prefsRow ? safeJsonParse<Record<string, unknown>>(prefsRow.value) : null,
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
              library_items: z.array(z.record(z.unknown())).default([]),
              claims: z.array(z.record(z.unknown())).default([]),
              identity_docs: z.array(z.record(z.unknown())).default([]),
              routines: z.array(z.record(z.unknown())).default([]),
            })
            .passthrough(),
        })
        .passthrough(),
    );

    const nowIso = new Date().toISOString();
    const threads = body.data.threads ?? [];
    const messages = body.data.messages ?? [];
    const boards = body.data.boards ?? [];
    const libraryItems = body.data.library_items ?? [];
    const sparks = body.data.sparks ?? [];
    const goals = body.data.goals ?? [];
    const identityDocs = body.data.identity_docs ?? [];
    const routines = body.data.routines ?? [];

    for (const item of libraryItems) {
      const storagePath = typeof item['storage_path'] === 'string' ? item['storage_path'] : '';
      const contentB64 = typeof item['content_b64'] === 'string' ? item['content_b64'] : '';
      if (storagePath && contentB64) {
        try {
          writeLibraryFile(workspaceDataDir, storagePath, Buffer.from(contentB64, 'base64'));
        } catch {
          // Ignore unsafe path entries cleanly
        }
      }
    }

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
      for (const item of libraryItems) {
        deps.db
          .prepare(
            `INSERT INTO library_items (id, source_run_id, title, artifact_kind, mime_type, content_hash, storage_path, bytes, tags_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET title = excluded.title, bytes = excluded.bytes`,
          )
          .run(
            String(item['id']),
            (item['source_run_id'] as string | null) ?? null,
            String(item['title'] ?? 'Restored Item'),
            String(item['artifact_kind'] ?? 'file'),
            String(item['mime_type'] ?? 'application/octet-stream'),
            String(item['content_hash'] ?? ''),
            String(item['storage_path'] ?? `library/${String(item['id'])}`),
            Number(item['bytes'] ?? 0),
            String(item['tags_json'] ?? '[]'),
            String(item['created_at'] ?? nowIso),
          );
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
      for (const r of routines) {
        deps.db
          .prepare(
            `INSERT INTO routines (id, title, cron_expr, sop_id, config_json, misfire_policy, enabled, next_run_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO NOTHING`,
          )
          .run(
            String(r['id']),
            String(r['title'] ?? 'Restored Routine'),
            String(r['cron_expr'] ?? '0 8 * * *'),
            String(r['sop_id'] ?? 'sop.digest.daily'),
            String(r['config_json'] ?? '{}'),
            String(r['misfire_policy'] ?? 'run_once'),
            Number(r['enabled'] ?? 1),
            String(r['next_run_at'] ?? nowIso),
            String(r['created_at'] ?? nowIso),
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
      if (typeof body.data['theme_id'] === 'string' && isThemeId(body.data['theme_id'])) {
        deps.db
          .prepare(
            `INSERT INTO system_meta (key, value, updated_at) VALUES ('theme_id', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          )
          .run(body.data['theme_id'], nowIso);
      }
      if (body.data['ui_prefs'] && typeof body.data['ui_prefs'] === 'object') {
        const parsedPrefs = UiPrefsSchema.safeParse(body.data['ui_prefs']);
        if (parsedPrefs.success) {
          deps.db
            .prepare(
              `INSERT INTO system_meta (key, value, updated_at) VALUES ('ui_prefs_v1', ?, ?)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            )
            .run(JSON.stringify(parsedPrefs.data), nowIso);
        }
      }
      appendAuditLog(deps.db, {
        actor: 'user',
        plane: 'interaction',
        action: 'backup.restored',
        targetRef: 'workspace',
        metadata: {
          threads: threads.length,
          boards: boards.length,
          library_items: libraryItems.length,
        },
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

  app.post('/api/system/reset', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          confirm: z.literal('RESET'),
          keep_models: z.boolean().default(true),
        })
        .strict(),
    );
    const nowIso = new Date().toISOString();

    withImmediateTx(deps.db, () => {
      deps.db.exec(`
        DELETE FROM thread_summaries;
        DELETE FROM messages_fts;
        DELETE FROM messages;
        DELETE FROM active_streams;
        DELETE FROM run_checkpoints;
        DELETE FROM run_context;
        DELETE FROM run_incidents;
        DELETE FROM run_steps;
        DELETE FROM runs;
        DELETE FROM approvals;
        DELETE FROM attention_queue;
        DELETE FROM sparks;
        DELETE FROM goals;
        DELETE FROM boards;
        DELETE FROM library_items;
        DELETE FROM routines;
        DELETE FROM claims_fts;
        DELETE FROM claim_versions;
        DELETE FROM claims;
        DELETE FROM threads;
      `);

      deps.db
        .prepare(
          `INSERT INTO threads (id, kind, title, pinned, created_at, updated_at)
           VALUES ('thread_main', 'main', '主线', 1, ?, ?)`,
        )
        .run(nowIso, nowIso);

      deps.db
        .prepare(
          `UPDATE user_state
           SET focus_mode = 'life', memory_paused = 0, interrupts_today = 0, updated_at = ?
           WHERE id = 1`,
        )
        .run(nowIso);

      deps.db
        .prepare(
          "DELETE FROM system_meta WHERE key IN ('character_config_v1', 'character_style_note_v1')",
        )
        .run();
      if (!body.keep_models) {
        deps.db
          .prepare("DELETE FROM system_meta WHERE key IN ('llm_profiles_v1', 'llm_catalog_v1')")
          .run();
      }

      deps.db.prepare('DELETE FROM identity_docs').run();
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'interaction',
        action: 'system.reset',
        targetRef: 'workspace',
        metadata: { keep_models: body.keep_models },
        timestamp: nowIso,
      });
    });

    for (const subdir of ['library', 'tasks', 'memory']) {
      const target = join(workspaceDataDir, subdir);
      if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
      }
    }

    restoreDefaultCompanionAvatar(deps.db, nowIso);

    if (!body.keep_models) {
      await deps.gateway.updateStudioConfig({
        profiles: [],
        defaultProfileId: null,
        assignments: {},
        mediaGeneration: null,
      });
    }

    deps.projector.syncThreeIdentityDocs({ displayName: 'Ailora' }, nowIso);
    withImmediateTx(deps.db, () => {
      appendEventLog(deps.db, {
        eventType: 'settings.updated',
        entityType: 'user_state',
        entityId: '1',
        payload: { reset_at: nowIso, keep_models: body.keep_models },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, reset_at: nowIso, keep_models: body.keep_models });
  });

  app.get('/api/usage/summary', (c) => {
    const since = c.req.query('since');
    const range = c.req.query('range');
    let resolvedSince = since;
    if (!resolvedSince && range && range !== 'all') {
      const now = Date.now();
      if (range === 'today') {
        resolvedSince = `${new Date(now).toISOString().slice(0, 10)}T00:00:00.000Z`;
      } else if (range === '7d') {
        resolvedSince = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
      } else if (range === '30d') {
        resolvedSince = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
      }
    }
    const breakdown = deps.gateway.getUsageBreakdown(resolvedSince);
    return c.json({
      range: range ?? (resolvedSince ? 'custom' : 'all'),
      items: breakdown.by_model,
      totals: breakdown.totals,
      by_plane: breakdown.by_plane,
      by_model: breakdown.by_model,
    });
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
