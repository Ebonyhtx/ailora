import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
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
  BrowserBridgeHelloSchema,
  CredentialHandleSchema,
  CursorPageQuerySchema,
  DeliveryIntentSchema,
  FocusModeSchema,
  McpOAuthStartSchema,
  formatApprovalDestinationLabel,
  safeJsonParse,
  type McpOAuthStartResponse,
} from '@ailora/protocol';
import {
  BrowserSessionGrantStore,
  ConnectorPolicyStore,
  PreapprovalStore,
  enrichCheckpointRecordForDisplay,
  loadApprovalPolicy,
  parsePaymentRequestJson,
  projectApprovalActionSummary,
  rowToCheckpointRecord,
  type ApprovalGate,
  type ApprovalPolicyState,
} from '../approval/index.js';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';

import type { ThreadProgressCoordinator } from './progress.js';
import {
  ApiProtocolSchema,
  ModelStudioConfigSchema,
  ProvidersConfigV2Schema,
  ReasoningEffortSchema,
  inferModelCapabilities,
  synthesizeProvidersV2FromStudio,
  synthesizeStudioFromCatalog,
  type ModelGateway,
  type ProvidersConfigV2,
} from '../llm/index.js';
import {
  RoutineScheduler,
  parseRunRecoveryState,
  reassignThreadOwnedGoalsAndRoutines,
  summarizeRouteMetrics,
  type BrowserSessionManager,
  type RunStore,
} from '../orchestrator/index.js';
import {
  applyTrashReminderDecision,
  createTrashExpiryReminders,
  getEntropyMetrics,
  HandoffStore,
  loadCharacterState,
  resolveUserTimeZone,
  restoreDefaultCompanionAvatar,
  runNightlyHousekeeping,
  SkillSteward,
  updateCharacterState,
  listStewardJobs,
  withStewardJob,
  type AttentionGate,
  type IdentityAndMarkdownProjector,
  type MemorySteward,
} from '../steward/index.js';
import type { AuthAndPairingService } from './auth.js';

import { createAiloraLogger } from './logger.js';
import { registerCheckpointRoutes } from './checkpoint-routes.js';
import { dismissExpiredApproval, reissueExpiredApproval } from './approval-lifecycle.js';
import { buildRangedFileResponse, resolveSafeDataPath } from './library-fs.js';

import type { MainTurnRouter } from './main-turn-router.js';
import type { RunControlFn } from './tools.js';
import type { RealtimeWsHub, WsSendSink } from './ws-hub.js';
import {
  SESSION_COOKIE_NAME,
  getBearerToken,
  parseJsonRequest,
  friendlyConnectorLabel,
  type HonoEnv,
  type InteractionRouteDeps,
} from './routes/shared.js';
import { registerProtectedAuthRoutes, registerPublicAuthRoutes } from './routes/auth-routes.js';
import { registerAttentionRoutes } from './routes/attention-routes.js';
import { registerBrowserRoutes } from './routes/browser-routes.js';
import { registerPermissionsRoutes } from './routes/permissions-routes.js';
import { registerSystemRoutes } from './routes/system-routes.js';
import { registerRunsRoutes } from './routes/runs-routes.js';
import { registerUsageSyncRoutes } from './routes/usage-sync-routes.js';
import { registerBackupRoutes } from './routes/backup-routes.js';
import { registerGoalsRoutinesRoutes } from './routes/goals-routines-routes.js';
import { registerBoardsRoutes } from './routes/boards-routes.js';
import { registerLibraryRoutes } from './routes/library-routes.js';
import { registerIdentityMemoryRoutes } from './routes/identity-memory-routes.js';
import { registerSearchRoutes } from './routes/search-routes.js';
export { SESSION_COOKIE_NAME } from './routes/shared.js';
export type { HonoEnv } from './routes/shared.js';

export interface CreateInteractionAppDeps {
  readonly db: DatabaseSync;
  readonly auth: AuthAndPairingService;
  readonly wsHub: RealtimeWsHub;
  readonly router: MainTurnRouter;
  readonly runStore: RunStore;
  readonly approvalGate: ApprovalGate;
  readonly steward: MemorySteward;
  readonly projector: IdentityAndMarkdownProjector;
  readonly attentionGate: AttentionGate;
  readonly gateway: ModelGateway;
  readonly logger?: Logger | undefined;
  readonly secureCookies?: boolean | undefined;
  readonly allowedOrigins?: readonly string[] | undefined;
  readonly dataDir?: string | undefined;
  readonly staticDir?: string | undefined;
  readonly scheduler?: RoutineScheduler | undefined;
  readonly browserSessionManager?: BrowserSessionManager | undefined;
  readonly connectorPolicy?: ConnectorPolicyStore | undefined;
  readonly preapprovalStore?: PreapprovalStore | undefined;
  readonly sandboxReady?: boolean | undefined;
  readonly onDrain?: (() => void) | undefined;
  readonly mcpInspect?:
    | ((serverId: string) => Promise<{
        readonly server_id: string;
        readonly name: string;
        readonly tools: ReadonlyArray<{
          readonly name: string;
          readonly description?: string | undefined;
          readonly risk_tier: string;
        }>;
      }>)
    | undefined;
  readonly mcpOAuthStart?:
    ((serverId: string, redirectUri: string) => Promise<McpOAuthStartResponse>) | undefined;
  readonly mcpOAuthComplete?:
    | ((
        serverId: string,
        input: { readonly state: string; readonly code: string },
      ) => Promise<{
        readonly ok: true;
        readonly server_id: string;
        readonly token_handle: string;
        readonly expires_in: number | null;
      }>)
    | undefined;
  readonly onRunSpawned?: (() => void) | undefined;
  readonly runControl?: RunControlFn | undefined;
  /** Returns the server-resolved vault master key for lazy unlock; never generates a new key. */
  readonly ensureVaultMasterKey?: (() => string) | undefined;
  readonly onApprovalDecided?: ((approval: { readonly status: string }) => void) | undefined;
  readonly onRunResumed?: (() => void) | undefined;
  readonly onHeartbeatSettingsChanged?: (() => void) | undefined;
  readonly progress?: ThreadProgressCoordinator | undefined;
}

const ApprovalDecideRouteSchema = z
  .object({
    decision: z.enum(['approve', 'deny', 'approved', 'denied']),
    scope: z.enum(['once', 'run', 'always']).optional(),
    decided_by_device_id: z.string().min(1).max(128).optional(),
    biometric_verified: z.boolean().optional(),
    remember_for_routine: z.boolean().optional(),
    remember_scope: z.boolean().optional(),
    remember_browser_session: z.boolean().optional(),
  })
  .strict();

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
    content: z.string().max(32_000).optional(),
    url: z.string().max(2048).optional(),
    library_item_id: z.string().max(128).optional(),
    board_id: z.string().max(128).optional(),
    path: z.string().max(400).optional(),
  })
  .strict();

const PostMessageSchema = z
  .object({
    text: z.string().max(32_000).default(''),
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

const CardResolveSchema = z
  .object({
    selected_value: z.string().max(500).optional(),
    selected_label: z.string().max(500).optional(),
    answers: z.record(z.string(), z.unknown()).optional(),
    status: z.enum(['approved', 'denied', 'answered']).default('answered'),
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
    font_scale: z.enum(['small', 'compact', 'comfortable', 'large', 'xlarge']).optional(),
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
    max_proactive_per_day: z.number().int().min(0).max(999).optional(),
    heartbeat_enabled: z.boolean().optional(),
    heartbeat_checks_per_day: z.number().int().min(1).max(4).optional(),
    auto_approve_personality_edits: z.boolean().optional(),
  })
  .strict();

const ApprovalPolicyPatchSchema = z
  .object({
    web_fetch: z.enum(['auto', 'ask']).optional(),
    external_message: z.literal('always_ask').optional(),
    payment_and_delete: z.literal('always_once').optional(),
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

const ModelConfigSaveSchema = z
  .object({
    providers_v2: ProvidersConfigV2Schema.optional(),
    /** Deprecated compatibility input: converted to canonical providers_v2 before persistence. */
    studio: ModelStudioConfigSchema.optional(),
    inline_secrets: z.record(z.string(), z.string().max(2048)).optional(),
  })
  .strict()
  .refine((val) => (val.providers_v2 !== undefined) !== (val.studio !== undefined), {
    message: 'Provide exactly one of providers_v2 or legacy studio',
  });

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
    font_scale: z
      .enum(['small', 'compact', 'comfortable', 'large', 'xlarge'])
      .default('comfortable'),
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
    max_proactive_per_day: z.number().int().min(0).max(999).default(3),
    heartbeat_enabled: z.boolean().default(true),
    heartbeat_checks_per_day: z.number().int().min(1).max(4).default(3),
    auto_approve_personality_edits: z.boolean().default(true),
  })
  .strict();

const PersonalVaultCreateSchema = z
  .object({
    name: z.string().min(1).max(80),
    site_url: z.string().max(300).optional(),
    username: z.string().max(160).optional(),
    secret: z.string().min(1).max(2048),
    notes: z.string().max(500).optional(),
  })
  .strict();

const PersonalVaultUpdateSchema = z
  .object({
    name: z.string().min(1).max(80).optional(),
    site_url: z.string().max(300).optional(),
    username: z.string().max(160).optional(),
    secret: z.string().min(1).max(2048).optional(),
    notes: z.string().max(500).nullable().optional(),
  })
  .strict();

export function createInteractionApp(deps: CreateInteractionAppDeps): {
  readonly app: Hono<HonoEnv>;
  readonly injectWebSocket: NodeWebSocket['injectWebSocket'];
} {
  const logger = deps.logger ?? createAiloraLogger({ level: 'silent' });
  const workspaceDataDir = deps.dataDir
    ? resolve(deps.dataDir)
    : mkdtempSync(join(tmpdir(), 'ailora-app-data-'));
  mkdirSync(workspaceDataDir, { recursive: true });
  const connectorPolicy = deps.connectorPolicy ?? new ConnectorPolicyStore(deps.db);
  const preapprovalStore = deps.preapprovalStore ?? new PreapprovalStore(deps.db);
  const routeDeps: InteractionRouteDeps = {
    ...deps,
    workspaceDataDir,
    connectorPolicy,
    preapprovalStore,
  };
  const drainState = { draining: false };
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
        "SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user')",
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
  registerPublicAuthRoutes(app, routeDeps);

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
    if (
      drainState.draining &&
      c.req.method !== 'GET' &&
      c.req.method !== 'HEAD' &&
      c.req.path !== '/api/system/resume' &&
      c.req.path !== '/api/system/drain'
    ) {
      const err = new AiloraError(
        'ERR_CONFLICT',
        'Ailora is draining; no new work is being accepted',
        { httpStatus: 503, retryable: false },
      );
      return c.json(err.toEnvelope(c.get('traceId') ?? `tr_${randomUUID()}`), 503);
    }
    await next();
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
    const items = [...rows].reverse();
    return c.json({
      items,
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
      refs: body.refs,
      quote: body.quote,
      clientMutationId: body.client_mutation_id,
      traceId: c.get('traceId'),
      forceDurableRun: body.force_durable_run,
      deliveryIntent: body.delivery_intent,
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
      use_case: string;
      impact_summary: string;
      risk_tier: 'low' | 'medium' | 'high';
      scope: 'once' | 'run' | 'always';
      status: 'pending' | 'approved' | 'denied' | 'expired';
      expires_at: string | null;
      created_at: string;
      dismissed_at?: string | null;
      checkpoint_id?: string | null;
      reissued_from_approval_id?: string | null;
    }>;

    const structuredCards = deps.db
      .prepare(
        `SELECT c.*, t.id AS active_thread_id
         FROM interaction_cards c
         LEFT JOIN threads t ON t.id = c.thread_id
         ORDER BY c.created_at DESC
         LIMIT 100`,
      )
      .all() as Array<{
      id: string;
      thread_id: string;
      message_id: string;
      run_id: string | null;
      approval_id: string | null;
      card_kind: string;
      title: string | null;
      questions_json: string;
      status: 'pending' | 'answered' | 'dismissed' | 'expired';
      blocks_presence: number;
      expires_at: string | null;
      created_at: string;
      active_thread_id: string | null;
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
    const structuredMsgIds = new Set(structuredCards.map((sc) => sc.message_id));
    const checkpointRows = deps.db
      .prepare('SELECT * FROM human_checkpoints ORDER BY created_at DESC, rowid DESC LIMIT 100')
      .all() as unknown as Array<import('../approval/index.js').HumanCheckpointRow>;
    const checkpointMsgIds = new Set(checkpointRows.map((row) => row.card_message_id));

    const unified: Array<Record<string, unknown>> = approvalRows.map((a) => {
      const effectiveStatus =
        a.status === 'pending' && a.expires_at && Date.parse(a.expires_at) <= nowMs
          ? 'expired'
          : a.status;
      const projected = projectApprovalActionSummary({
        connector: a.connector,
        destination: formatApprovalDestinationLabel(a.use_case, a.destination, 'zh'),
        use_case: a.use_case,
        impact_summary: a.impact_summary,
        risk_tier: a.risk_tier,
        scope: a.scope,
        expires_at: a.expires_at,
      });
      return {
        id: a.id,
        source_kind: 'approval',
        title: a.impact_summary,
        subtitle: `${friendlyConnectorLabel(a.connector)} · ${formatApprovalDestinationLabel(a.use_case, a.destination, 'zh')}`,
        action_summary: projected.action_summary,
        risk_reason: projected.risk_reason,
        status: effectiveStatus,
        thread_id: a.thread_id ?? 'thread_main',
        message_id: a.card_message_id,
        approval_id: a.id,
        run_id: a.run_id,
        connector: a.connector,
        destination: formatApprovalDestinationLabel(a.use_case, a.destination, 'zh'),
        use_case: a.use_case,
        scope: a.scope,
        risk_tier: a.risk_tier,
        expires_at: a.expires_at,
        dismissed_at: a.dismissed_at ?? null,
        checkpoint_id: a.checkpoint_id ?? null,
        reissued_from_approval_id: a.reissued_from_approval_id ?? null,
        is_jumpable: effectiveStatus === 'pending' && !a.dismissed_at && Boolean(a.thread_id),
        created_at: a.created_at,
      };
    });

    for (const row of checkpointRows) {
      const rec = rowToCheckpointRecord(row);
      unified.push({
        id: rec.id,
        source_kind: 'checkpoint',
        checkpoint_id: rec.id,
        checkpoint_kind: rec.kind,
        title: rec.title,
        subtitle: rec.prompt,
        status: rec.status,
        thread_id: rec.thread_id,
        message_id: row.card_message_id,
        run_id: rec.run_id,
        expires_at: null,
        decided_at: rec.decided_at ?? null,
        created_at: rec.created_at,
        evidence: rec.evidence,
        spend: rec.spend ?? null,
        merged_payment: Boolean(parsePaymentRequestJson(row.payment_request_json)),
        is_jumpable: rec.status === 'pending' && Boolean(rec.thread_id),
      });
    }

    for (const sc of structuredCards) {
      if (sc.approval_id && approvalRows.some((a) => a.id === sc.approval_id)) continue;
      // Personality proposal cards are represented by the richer proposal entry below.
      if (sc.card_kind === 'proposal') continue;
      const effectiveStatus =
        sc.status === 'pending' && sc.expires_at && Date.parse(sc.expires_at) <= nowMs
          ? 'expired'
          : sc.status;
      let subtitle = '';
      try {
        const qs = JSON.parse(sc.questions_json) as Array<{ prompt?: string }>;
        subtitle = qs[0]?.prompt ?? '';
      } catch {
        // ignore
      }
      unified.push({
        id: sc.message_id,
        card_id: sc.id,
        source_kind: 'card',
        card_kind: sc.card_kind,
        title: sc.title || subtitle || '轻声确认',
        subtitle,
        status: effectiveStatus,
        thread_id: sc.thread_id,
        message_id: sc.message_id,
        expires_at: sc.expires_at,
        is_jumpable:
          effectiveStatus === 'pending' &&
          Boolean(sc.active_thread_id) &&
          (!sc.expires_at || Date.parse(sc.expires_at) > nowMs),
        created_at: sc.created_at,
      });
    }

    for (const msg of cardRows) {
      if (
        approvalMsgIds.has(msg.id) ||
        structuredMsgIds.has(msg.id) ||
        checkpointMsgIds.has(msg.id)
      ) {
        continue;
      }
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(msg.content_json) as Record<string, unknown>;
      } catch {
        // Ignore unparseable card payload
      }
      if (parsed['kind'] === 'checkpoint') continue;
      const rawStatus = typeof parsed['status'] === 'string' ? parsed['status'] : 'pending';
      const expiresAt = typeof parsed['expires_at'] === 'string' ? parsed['expires_at'] : null;
      const effectiveStatus =
        rawStatus === 'pending' && expiresAt && Date.parse(expiresAt) <= nowMs
          ? 'expired'
          : rawStatus === 'resolved'
            ? 'answered'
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
        is_jumpable: effectiveStatus === 'pending',
        created_at: msg.created_at,
      });
    }

    const proposalRows = deps.db
      .prepare(
        `SELECT p.id, p.thread_id, p.run_id, p.doc_key, p.reason_md, p.status,
                p.decided_at, p.created_at, p.card_id, p.card_message_id, t.title AS thread_title
         FROM personality_proposals p
         LEFT JOIN threads t ON t.id = p.thread_id
         ORDER BY p.created_at DESC
         LIMIT 100`,
      )
      .all() as Array<{
      id: string;
      thread_id: string | null;
      run_id: string | null;
      doc_key: 'IDENTITY.md' | 'SOUL.md' | 'USER.md';
      reason_md: string;
      status: 'pending' | 'approved' | 'rejected' | 'stale';
      decided_at: string | null;
      created_at: string;
      card_id?: string | null | undefined;
      card_message_id?: string | null | undefined;
      thread_title: string | null;
    }>;

    for (const p of proposalRows) {
      const docLabel =
        p.doc_key === 'SOUL.md' ? '心性' : p.doc_key === 'USER.md' ? '关于你' : '自述';
      const reasonFirstLine = p.reason_md.trim().split(/\n/)[0]?.trim() ?? '';
      unified.push({
        id: p.id,
        source_kind: 'proposal',
        proposal_kind: 'personality',
        doc_key: p.doc_key,
        title: `关于「${docLabel}」的一处修改提议`,
        subtitle: reasonFirstLine || `提议修改 ${p.doc_key}`,
        status: p.status,
        thread_id: p.thread_id ?? 'thread_main',
        message_id: p.card_message_id ?? '',
        expires_at: null,
        decided_at: p.decided_at,
        is_jumpable: p.status === 'pending' && Boolean(p.thread_id),
        created_at: p.created_at,
      });
    }

    unified.sort((a, b) =>
      String(b['created_at'] ?? '').localeCompare(String(a['created_at'] ?? '')),
    );
    return c.json({ items: unified });
  });

  app.get('/api/requests/:id', (c) => {
    const id = c.req.param('id');
    const nowMs = Date.now();
    const loadRun = (runId: string | null | undefined) => {
      if (!runId) return null;
      const row = deps.db
        .prepare(
          `SELECT id, title, status, worker_label, worker_adapter, summary_md, thread_id
           FROM runs WHERE id = ? AND agent_role <> 'verifier'`,
        )
        .get(runId) as Record<string, unknown> | undefined;
      return row ?? null;
    };
    const loadThread = (threadId: string | null | undefined) => {
      if (!threadId) return null;
      const row = deps.db
        .prepare('SELECT id, title, kind FROM threads WHERE id = ?')
        .get(threadId) as Record<string, unknown> | undefined;
      return row ?? null;
    };
    const parseJsonObject = (raw: unknown): Record<string, unknown> => {
      if (typeof raw !== 'string' || !raw.trim()) return {};
      try {
        const parsed = JSON.parse(raw) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      } catch {
        return {};
      }
    };
    const parseJsonArray = (raw: unknown): unknown[] => {
      if (typeof raw !== 'string' || !raw.trim()) return [];
      try {
        const parsed = JSON.parse(raw) as unknown;
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };
    const questionPrompt = (q: unknown): string => {
      if (q && typeof q === 'object' && 'prompt' in q) {
        const prompt = (q as { prompt?: unknown }).prompt;
        if (typeof prompt === 'string') return prompt;
      }
      return '';
    };

    // 1. Approval request
    const approval = deps.db
      .prepare(
        `SELECT a.*, m.thread_id, m.content_json AS message_content_json
         FROM approvals a
         LEFT JOIN messages m ON m.id = a.card_message_id
         WHERE a.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    if (approval) {
      const rawStatus = String(approval['status'] ?? 'pending');
      const expiresAt = (approval['expires_at'] as string | null) ?? null;
      const status =
        rawStatus === 'pending' && expiresAt && Date.parse(expiresAt) <= nowMs
          ? 'expired'
          : rawStatus;
      const approvalRun = loadRun((approval['run_id'] as string | null) ?? null);
      const threadId =
        (approval['thread_id'] as string | null) ??
        (approvalRun?.['thread_id'] as string | undefined) ??
        null;
      const projected = projectApprovalActionSummary({
        connector: String(approval['connector'] ?? ''),
        destination: String(approval['destination'] ?? ''),
        use_case: String(approval['use_case'] ?? ''),
        impact_summary: String(approval['impact_summary'] ?? '需要确认'),
        script_preview: (approval['script_preview'] as string | null) ?? null,
        risk_tier:
          approval['risk_tier'] === 'high' || approval['risk_tier'] === 'medium'
            ? approval['risk_tier']
            : 'low',
        scope:
          approval['scope'] === 'run' || approval['scope'] === 'always'
            ? approval['scope']
            : 'once',
        expires_at: expiresAt,
      });
      return c.json({
        id,
        source_kind: 'approval',
        title: String(approval['impact_summary'] ?? '需要确认'),
        subtitle: `${friendlyConnectorLabel(String(approval['connector'] ?? ''))} · ${formatApprovalDestinationLabel(String(approval['use_case'] ?? ''), String(approval['destination'] ?? ''), 'zh')}`,
        action_summary: projected.action_summary,
        risk_reason: projected.risk_reason,
        status,
        thread_id: threadId ?? 'thread_main',
        message_id: String(approval['card_message_id'] ?? ''),
        expires_at: expiresAt,
        created_at: String(approval['created_at'] ?? ''),
        decided_at: (approval['decided_at'] as string | null) ?? null,
        dismissed_at: (approval['dismissed_at'] as string | null) ?? null,
        questions: [],
        answers: null,
        approval: {
          id: String(approval['id']),
          connector: String(approval['connector'] ?? ''),
          destination: formatApprovalDestinationLabel(
            String(approval['use_case'] ?? ''),
            String(approval['destination'] ?? ''),
            'zh',
          ),
          destination_label_zh: formatApprovalDestinationLabel(
            String(approval['use_case'] ?? ''),
            String(approval['destination'] ?? ''),
            'zh',
          ),
          destination_label_en: formatApprovalDestinationLabel(
            String(approval['use_case'] ?? ''),
            String(approval['destination'] ?? ''),
            'en',
          ),
          use_case: String(approval['use_case'] ?? ''),
          impact_summary: String(approval['impact_summary'] ?? ''),
          action_summary: projected.action_summary,
          risk_reason: projected.risk_reason,
          script_preview: (approval['script_preview'] as string | null) ?? null,
          scope: String(approval['scope'] ?? 'once'),
          risk_tier: String(approval['risk_tier'] ?? 'low'),
          status,
          expires_at: expiresAt,
          decided_at: (approval['decided_at'] as string | null) ?? null,
          consumed_at: (approval['consumed_at'] as string | null) ?? null,
          granted_by_device_id: (approval['granted_by_device_id'] as string | null) ?? null,
          dismissed_at: (approval['dismissed_at'] as string | null) ?? null,
          dismissed_by_device_id: (approval['dismissed_by_device_id'] as string | null) ?? null,
          checkpoint_id: (approval['checkpoint_id'] as string | null) ?? null,
          spend_fingerprint: (approval['spend_fingerprint'] as string | null) ?? null,
          reissued_from_approval_id:
            (approval['reissued_from_approval_id'] as string | null) ?? null,
        },
        proposal: null,
        run: approvalRun,
        thread: loadThread(threadId),
      });
    }

    // 1b. Human checkpoint request (by checkpoint id or card message id)
    const checkpointRow = deps.db
      .prepare('SELECT * FROM human_checkpoints WHERE id = ? OR card_message_id = ? LIMIT 1')
      .get(id, id) as import('../approval/index.js').HumanCheckpointRow | undefined;
    if (checkpointRow) {
      const enriched = enrichCheckpointRecordForDisplay(deps.db, checkpointRow);
      return c.json({
        id: enriched.id,
        source_kind: 'checkpoint',
        checkpoint_kind: enriched.kind,
        title: enriched.title,
        subtitle: enriched.prompt,
        status: enriched.status,
        thread_id: enriched.thread_id,
        message_id: checkpointRow.card_message_id,
        expires_at: null,
        created_at: enriched.created_at,
        decided_at: enriched.decided_at ?? null,
        questions: [],
        answers: null,
        approval: null,
        proposal: null,
        checkpoint: enriched,
        evidence: enriched.evidence,
        run: loadRun(enriched.run_id),
        thread: loadThread(enriched.thread_id),
      });
    }

    // 2. Personality proposal (by proposal id, card id, or card message id)
    const proposal = deps.db
      .prepare(
        `SELECT * FROM personality_proposals
         WHERE id = ? OR card_id = ? OR card_message_id = ? LIMIT 1`,
      )
      .get(id, id, id) as Record<string, unknown> | undefined;
    if (proposal) {
      const docKey = String(proposal['doc_key'] ?? 'SOUL.md');
      const docLabel = docKey === 'SOUL.md' ? '心性' : docKey === 'USER.md' ? '关于你' : '自述';
      const reason = String(proposal['reason_md'] ?? '').trim();
      return c.json({
        id: String(proposal['id']),
        card_id: (proposal['card_id'] as string | null) ?? undefined,
        source_kind: 'proposal',
        proposal_kind: 'personality',
        doc_key: docKey,
        title: `关于「${docLabel}」的一处修改提议`,
        subtitle: reason.split(/\n/)[0]?.trim() || `提议修改 ${docKey}`,
        status: String(proposal['status'] ?? 'pending'),
        thread_id: (proposal['thread_id'] as string | null) ?? 'thread_main',
        message_id: (proposal['card_message_id'] as string | null) ?? '',
        expires_at: null,
        created_at: String(proposal['created_at'] ?? ''),
        decided_at: (proposal['decided_at'] as string | null) ?? null,
        questions: [],
        answers: null,
        approval: null,
        proposal: {
          id: String(proposal['id']),
          doc_key: docKey,
          base_sha256: String(proposal['base_sha256'] ?? ''),
          proposed_content_md: String(proposal['proposed_content_md'] ?? ''),
          diff_md: String(proposal['diff_md'] ?? ''),
          reason_md: reason,
          status: String(proposal['status'] ?? 'pending'),
          decided_at: (proposal['decided_at'] as string | null) ?? null,
        },
        run: loadRun((proposal['run_id'] as string | null) ?? null),
        thread: loadThread((proposal['thread_id'] as string | null) ?? null),
      });
    }

    // 3. Structured interaction card (by card id or message id)
    const card = deps.db
      .prepare(
        `SELECT c.*, m.content_json AS message_content_json, m.thread_id AS message_thread_id
         FROM interaction_cards c
         LEFT JOIN messages m ON m.id = c.message_id
         WHERE c.id = ? OR c.message_id = ?
         LIMIT 1`,
      )
      .get(id, id) as Record<string, unknown> | undefined;
    if (card) {
      const rawStatus = String(card['status'] ?? 'pending');
      const expiresAt = (card['expires_at'] as string | null) ?? null;
      const status =
        rawStatus === 'pending' && expiresAt && Date.parse(expiresAt) <= nowMs
          ? 'expired'
          : rawStatus;
      const questions = parseJsonArray(card['questions_json']);
      const msgContent = parseJsonObject(card['message_content_json']);
      const answersRaw = card['answers_json'] ?? msgContent['answers'];
      let answers: unknown = null;
      if (typeof answersRaw === 'string') {
        try {
          answers = JSON.parse(answersRaw) as unknown;
        } catch {
          answers = null;
        }
      } else if (answersRaw && typeof answersRaw === 'object') {
        answers = answersRaw;
      }
      const threadId = String(card['thread_id'] ?? card['message_thread_id'] ?? 'thread_main');
      const firstPrompt = questionPrompt(questions[0]);
      return c.json({
        id: String(card['message_id'] ?? id),
        card_id: String(card['id']),
        source_kind: 'card',
        card_kind: String(card['card_kind'] ?? 'question'),
        title: String(card['title'] ?? msgContent['title'] ?? (firstPrompt || '轻声确认')),
        subtitle:
          typeof msgContent['prompt'] === 'string'
            ? msgContent['prompt']
            : questionPrompt(questions[0]),
        status,
        thread_id: threadId,
        message_id: String(card['message_id'] ?? id),
        expires_at: expiresAt,
        created_at: String(card['created_at'] ?? ''),
        decided_at: (card['resolved_at'] as string | null) ?? null,
        questions,
        answers,
        selected_value: msgContent['selected_value'] ?? null,
        selected_label: msgContent['selected_label'] ?? null,
        approval: null,
        proposal: null,
        run: loadRun((card['run_id'] as string | null) ?? null),
        thread: loadThread(threadId),
      });
    }

    // 4. Legacy card message
    const msg = deps.db
      .prepare(
        'SELECT id, thread_id, role, content_json, run_id, created_at FROM messages WHERE id = ?',
      )
      .get(id) as Record<string, unknown> | undefined;
    if (msg && typeof msg['content_json'] === 'string') {
      const parsed = parseJsonObject(msg['content_json']);
      if (msg['role'] === 'card' || parsed['card_id'] || parsed['questions'] || parsed['options']) {
        const rawStatus = String(parsed['status'] ?? 'pending');
        const expiresAt = typeof parsed['expires_at'] === 'string' ? parsed['expires_at'] : null;
        const status =
          rawStatus === 'pending' && expiresAt && Date.parse(expiresAt) <= nowMs
            ? 'expired'
            : rawStatus === 'resolved'
              ? 'answered'
              : rawStatus;
        const questions = Array.isArray(parsed['questions'])
          ? parsed['questions']
          : Array.isArray(parsed['options'])
            ? [
                {
                  id: 'q1',
                  prompt:
                    (typeof parsed['prompt'] === 'string' && parsed['prompt']) ||
                    (typeof parsed['title'] === 'string' && parsed['title']) ||
                    '请确认',
                  kind: parsed['kind'] === 'multi' ? 'multi_select' : 'single_select',
                  options: parsed['options'],
                },
              ]
            : [];
        const answers =
          parsed['answers'] ??
          (parsed['selected_value'] !== undefined
            ? { selected_value: parsed['selected_value'], selected_label: parsed['selected_label'] }
            : null);
        const threadId = String(msg['thread_id'] ?? 'thread_main');
        return c.json({
          id: String(msg['id']),
          source_kind: 'card',
          title:
            (typeof parsed['title'] === 'string' && parsed['title']) ||
            (typeof parsed['prompt'] === 'string' && parsed['prompt']) ||
            '轻声确认',
          subtitle: typeof parsed['prompt'] === 'string' ? parsed['prompt'] : '',
          status,
          thread_id: threadId,
          message_id: String(msg['id']),
          expires_at: expiresAt,
          created_at: String(msg['created_at'] ?? parsed['created_at'] ?? ''),
          decided_at: (typeof parsed['resolved_at'] === 'string' && parsed['resolved_at']) || null,
          questions,
          answers,
          selected_value: parsed['selected_value'] ?? null,
          selected_label: parsed['selected_label'] ?? null,
          approval: null,
          proposal: null,
          run: loadRun((msg['run_id'] as string | null) ?? null),
          thread: loadThread(threadId),
        });
      }
    }

    throw new AiloraError('ERR_NOT_FOUND', `Request "${id}" not found`);
  });

  app.post('/api/approvals/:id/decide', async (c) => {
    const body = await parseJsonRequest(c, ApprovalDecideRouteSchema);
    const approvalId = c.req.param('id');
    const session = c.get('session');
    const normalizedDecision =
      body.decision === 'approve' || body.decision === 'approved' ? 'approve' : 'deny';
    const actorDeviceId = session?.deviceId ?? body.decided_by_device_id ?? 'user';
    const before = deps.approvalGate.getById(approvalId);
    if (!before) throw new AiloraError('ERR_NOT_FOUND', `Approval "${approvalId}" not found`);

    if (
      [body.remember_scope, body.remember_for_routine, body.remember_browser_session].filter(
        Boolean,
      ).length > 1
    ) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Only one remember option may be combined in a single approval decision',
      );
    }

    if (body.remember_scope) {
      if (normalizedDecision !== 'approve') {
        throw new AiloraError('ERR_VALIDATION', 'remember_scope requires an approval');
      }
      if (before.risk_tier === 'high') {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'High-risk actions always require a fresh once confirmation',
        );
      }
      if (!PreapprovalStore.isGrantableCapabilityUseCase(before.use_case)) {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'Payments, permanent deletes, and external sends cannot be remembered as a long-lived grant',
        );
      }
      PreapprovalStore.validateCapabilityGrantTarget({
        connector: before.connector,
        destination: before.destination,
        use_case: before.use_case,
      });
    }

    if (body.remember_browser_session) {
      if (normalizedDecision !== 'approve') {
        throw new AiloraError('ERR_VALIDATION', 'remember_browser_session requires an approval');
      }
      if (before.risk_tier === 'high') {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'High-risk browser actions always require a fresh once confirmation',
        );
      }
      const metaRowForSession = before.run_id
        ? (deps.db
            .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
            .get(before.run_id) as { value_json: string } | undefined)
        : undefined;
      let routineBoundForSession = false;
      if (metaRowForSession) {
        try {
          const meta = JSON.parse(metaRowForSession.value_json) as { routine_id?: unknown };
          routineBoundForSession = typeof meta.routine_id === 'string' && Boolean(meta.routine_id);
        } catch {
          routineBoundForSession = false;
        }
      }
      if (
        before.connector.trim().toLowerCase() !== 'browser' ||
        !PreapprovalStore.isBrowserSessionGrantableUseCase(before.use_case) ||
        !before.run_id ||
        before.run_id === 'browser' ||
        routineBoundForSession
      ) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'remember_browser_session requires a benign browser click/type approval in a task run',
        );
      }
    }

    let routineIdForRemember: string | undefined;
    if (body.remember_for_routine) {
      if (normalizedDecision !== 'approve') {
        throw new AiloraError('ERR_VALIDATION', 'remember_for_routine requires an approval');
      }
      if (before.risk_tier === 'high') {
        throw new AiloraError(
          'ERR_APPROVAL_HIGH_RISK_SCOPE',
          'High-risk actions always require a fresh once confirmation',
        );
      }
      if (PreapprovalStore.isNonDelegableUseCase(before.use_case)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Payments, deletes, and external sends cannot be granted to an unattended routine',
        );
      }
      if (!before.run_id) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'remember_for_routine requires a scheduled routine run',
        );
      }
      const approvedRunId = before.run_id;
      const metaRow = deps.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(approvedRunId) as { value_json: string } | undefined;
      let routineId: string | undefined;
      if (metaRow) {
        try {
          const meta = JSON.parse(metaRow.value_json) as { routine_id?: unknown };
          if (typeof meta.routine_id === 'string' && meta.routine_id) routineId = meta.routine_id;
        } catch {
          routineId = undefined;
        }
      }
      if (!routineId) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'remember_for_routine requires a scheduled routine run',
        );
      }
      routineIdForRemember = routineId;
    }

    const updated = deps.approvalGate.decideApproval(approvalId, {
      decision: normalizedDecision,
      ...(body.scope ? { scope: body.scope } : {}),
      decided_by_device_id: actorDeviceId,
      ...(body.biometric_verified !== undefined
        ? { biometric_verified: body.biometric_verified }
        : {}),
    });
    if (
      updated.status === 'approved' &&
      updated.checkpoint_id &&
      updated.reissued_from_approval_id
    ) {
      const nowIso = new Date().toISOString();
      withImmediateTx(deps.db, () => {
        appendAuditLog(deps.db, {
          actor: actorDeviceId,
          plane: 'approval',
          action: 'checkpoint.payment_reconfirmed',
          targetRef: updated.checkpoint_id,
          metadata: {
            run_id: updated.run_id ?? null,
            approval_id: updated.id,
            original_approval_id: updated.reissued_from_approval_id,
            spend_fingerprint: updated.spend_fingerprint ?? null,
            device_id: actorDeviceId,
          },
          timestamp: nowIso,
        });
      });
    }

    if (body.remember_scope && updated.status === 'approved') {
      // Dedupe/merge by capability tuple inside PreapprovalStore. Never store safety red lines.
      preapprovalStore.createCapabilityGrant({
        connector: updated.connector,
        destination: updated.destination,
        use_case: updated.use_case,
        source_approval_id: updated.id,
        actorDeviceId,
      });
    }

    if (body.remember_browser_session && updated.status === 'approved' && updated.run_id) {
      new BrowserSessionGrantStore(deps.db).create({
        runId: updated.run_id,
        site: updated.destination,
        useCase: updated.use_case,
        sourceApprovalId: updated.id,
        actorDeviceId,
      });
    }

    if (routineIdForRemember && updated.status === 'approved') {
      const activeExisting = preapprovalStore
        .list(false)
        .some(
          (item) =>
            item.routine_id === routineIdForRemember &&
            item.connector === updated.connector &&
            item.destination === updated.destination &&
            item.use_case === updated.use_case &&
            Date.parse(item.expires_at) > Date.now(),
        );
      if (!activeExisting) {
        preapprovalStore.create(
          {
            connector: updated.connector,
            destination: updated.destination,
            use_case: updated.use_case,
            currency: 'USD',
            constraints: { source_approval_id: updated.id },
            expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
            routine_id: routineIdForRemember,
            max_actions: 200,
          },
          actorDeviceId,
        );
      }
    }

    if (updated.run_id) {
      const linkedRun = deps.runStore.getRunById(updated.run_id);
      if (
        linkedRun &&
        (linkedRun.status === 'awaiting_approval' || linkedRun.status === 'interrupted')
      ) {
        if (updated.status === 'approved') {
          const wasInterrupted = linkedRun.status === 'interrupted';
          deps.runStore.transitionRun(linkedRun.id, 'running', {
            reason: wasInterrupted ? 'approval_approved_interrupted' : 'approval_approved',
            leaseOwner: 'resume_pending',
            leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
            nextStep: 'resume_worker',
            ...(wasInterrupted
              ? {
                  recoveryState: {
                    ...parseRunRecoveryState(linkedRun.recovery_state_json),
                    resumed_at: new Date().toISOString(),
                  },
                }
              : {}),
          });
          deps.onApprovalDecided?.(updated);
          deps.progress?.note({
            threadId: linkedRun.thread_id,
            runId: linkedRun.id,
            state: 'working',
            reason: wasInterrupted ? 'approval_resumed_interrupted' : 'approval_approved',
            isRoot: !linkedRun.parent_run_id,
          });
        } else if (updated.status === 'denied') {
          deps.runStore.transitionRun(linkedRun.id, 'cancelled', {
            reason: 'approval_denied',
            acceptanceStatus: 'not_applicable',
          });
          deps.progress?.note({
            threadId: linkedRun.thread_id,
            runId: linkedRun.id,
            state: 'idle',
            reason: 'approval_denied',
            terminal: true,
            isRoot: !linkedRun.parent_run_id,
          });
        }
      }
    }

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

  app.post('/api/approvals/:id/dismiss', (c) => {
    const session = c.get('session');
    const updated = dismissExpiredApproval(
      { db: deps.db, runStore: deps.runStore, approvalGate: deps.approvalGate },
      {
        approvalId: c.req.param('id'),
        actorDeviceId: session?.deviceId ?? 'user',
      },
    );
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  app.post('/api/approvals/:id/reissue', (c) => {
    const session = c.get('session');
    const result = reissueExpiredApproval(
      { db: deps.db, runStore: deps.runStore, approvalGate: deps.approvalGate },
      {
        approvalId: c.req.param('id'),
        actorDeviceId: session?.deviceId ?? 'user',
      },
    );
    deps.onRunResumed?.();
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, ...result });
  });

  app.get('/api/approval-policy', (c) => c.json(loadApprovalPolicy(deps.db)));

  app.patch('/api/approval-policy', async (c) => {
    const body = await parseJsonRequest(c, ApprovalPolicyPatchSchema);
    const cur = loadApprovalPolicy(deps.db);
    const next: ApprovalPolicyState = {
      web_fetch: body.web_fetch ?? cur.web_fetch,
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
    const cardRow = deps.db
      .prepare(
        'SELECT id, message_id, thread_id, run_id, card_kind, title, questions_json FROM interaction_cards WHERE id = ? OR message_id = ?',
      )
      .get(id, id) as
      | {
          id: string;
          message_id: string;
          thread_id: string;
          run_id: string | null;
          card_kind: string;
          title: string;
          questions_json: string;
        }
      | undefined;

    const targetMessageId = cardRow?.message_id ?? id;
    const row = deps.db
      .prepare('SELECT id, thread_id, role, content_json FROM messages WHERE id = ?')
      .get(targetMessageId) as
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
      .get(targetMessageId) as { id: string } | undefined;
    if (linkedApproval) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Approval requests must be resolved through /api/approvals/:id/decide',
      );
    }
    if (cardRow?.card_kind === 'proposal') {
      const linkedProposal = deps.db
        .prepare('SELECT id FROM personality_proposals WHERE card_id = ? OR card_message_id = ?')
        .get(cardRow.id, targetMessageId) as { id: string } | undefined;
      if (linkedProposal) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `Proposal cards must be decided through /api/identity/proposals/${linkedProposal.id}/decide`,
        );
      }
    }

    const nowIso = new Date().toISOString();
    let current: Record<string, unknown> = {};
    try {
      const parsed = safeJsonParse(row.content_json, z.record(z.unknown()));
      current = parsed;
    } catch {
      current = {};
    }
    const cardTableStatus = body.status === 'denied' ? 'dismissed' : 'answered';
    const updatedContent = {
      ...current,
      status: body.status,
      ...(body.selected_value !== undefined ? { selected_value: body.selected_value } : {}),
      ...(body.selected_label !== undefined ? { selected_label: body.selected_label } : {}),
      ...(body.answers !== undefined ? { answers: body.answers } : {}),
      resolved_at: nowIso,
    };

    let reminderAction = '';
    if (typeof body.selected_value === 'string') reminderAction = body.selected_value;
    if (!reminderAction && body.answers) {
      const answersObj = body.answers as Record<string, unknown>;
      const raw = answersObj['trash_action'] ?? Object.values(answersObj)[0];
      if (typeof raw === 'string') reminderAction = raw;
      else if (Array.isArray(raw) && typeof raw[0] === 'string') reminderAction = raw[0];
    }
    let reminderResult: { restored: boolean; muted: boolean } | null = null;
    const reminderMeta = current['reminder'] as
      { target_kind?: string; target_id?: string } | undefined;
    if (
      cardRow?.card_kind === 'reminder' &&
      reminderMeta &&
      (reminderMeta.target_kind === 'item' || reminderMeta.target_kind === 'board') &&
      typeof reminderMeta.target_id === 'string'
    ) {
      const decision = applyTrashReminderDecision({
        db: deps.db,
        targetKind: reminderMeta.target_kind,
        targetId: reminderMeta.target_id,
        action: reminderAction || 'let_expire',
        ...(typeof current['attention_id'] === 'string'
          ? { attentionId: current['attention_id'] }
          : {}),
        nowIso,
      });
      reminderResult = { restored: decision.restored, muted: decision.muted };
    }

    withImmediateTx(deps.db, () => {
      deps.db
        .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
        .run(JSON.stringify(updatedContent), row.id);
      if (cardRow) {
        deps.db
          .prepare(
            `UPDATE interaction_cards
             SET status = ?, answers_json = COALESCE(?, answers_json), resolved_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            cardTableStatus,
            body.answers ? JSON.stringify(body.answers) : null,
            nowIso,
            nowIso,
            cardRow.id,
          );
        // Resolve the attention row tied to this card so the capsule/digest never keeps
        // showing a request the user has already answered or dismissed.
        const markAttention = (whereSql: string, ...params: string[]) =>
          deps.db
            .prepare(
              `UPDATE attention_queue
               SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, ?)
               WHERE resolved_at IS NULL AND ${whereSql}`,
            )
            .run(nowIso, cardTableStatus, ...params);
        const linkedAttentionId =
          typeof current['attention_id'] === 'string' ? current['attention_id'] : null;
        if (linkedAttentionId) {
          markAttention('id = ?', linkedAttentionId);
        }
        if (cardRow.card_kind === 'reminder') {
          if (reminderMeta?.target_kind && typeof reminderMeta.target_id === 'string') {
            markAttention(
              "kind = 'digest' AND ref_id = ?",
              `${reminderMeta.target_kind}:${reminderMeta.target_id}`,
            );
          }
        } else if (!linkedAttentionId) {
          markAttention(
            "kind IN ('run_alert', 'digest') AND ref_id = ? AND title = ?",
            cardRow.run_id ?? cardRow.thread_id,
            cardRow.title,
          );
          if (cardRow.run_id) {
            markAttention(
              'dedupe_key = ?',
              `worker_card:${cardRow.run_id}:${cardRow.title.slice(0, 80)}`,
            );
          }
        }
      }
      appendEventLog(deps.db, {
        eventType: 'card.updated',
        entityType: 'card',
        entityId: cardRow?.id ?? row.id,
        payload: {
          card_id: cardRow?.id ?? row.id,
          message_id: row.id,
          thread_id: row.thread_id,
          status: cardTableStatus,
        },
        createdAt: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({
      ok: true,
      id: row.id,
      thread_id: row.thread_id,
      status: cardTableStatus,
      ...(reminderResult ? { reminder: reminderResult } : {}),
    });
  });

  // ---------------------------------------------------------------------------
  // Wave 5 — Browser matrix, connector policies, pre-approvals, capabilities & receipts
  // ---------------------------------------------------------------------------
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
      runtime: {
        sandbox_ready: deps.sandboxReady === true,
      },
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
      ...(body.heartbeat_enabled !== undefined
        ? { heartbeat_enabled: body.heartbeat_enabled }
        : {}),
      ...(body.heartbeat_checks_per_day !== undefined
        ? { heartbeat_checks_per_day: body.heartbeat_checks_per_day }
        : {}),
      ...(body.auto_approve_personality_edits !== undefined
        ? { auto_approve_personality_edits: body.auto_approve_personality_edits }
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
        body.max_proactive_per_day !== undefined ||
        body.heartbeat_enabled !== undefined ||
        body.heartbeat_checks_per_day !== undefined ||
        body.auto_approve_personality_edits !== undefined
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
    if (body.heartbeat_enabled !== undefined || body.heartbeat_checks_per_day !== undefined) {
      deps.onHeartbeatSettingsChanged?.();
    }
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
      deps.projector.syncIdentityDocs({ displayName: body.display_name });
    }
    deps.wsHub.flushPendingEvents();
    return c.json(updated);
  });

  const ensureVaultUnlocked = () => {
    if (deps.gateway.getVaultStatus().vault_unlocked) return;
    if (!deps.ensureVaultMasterKey) {
      throw new AiloraError(
        'ERR_VAULT_LOCKED',
        'Vault is locked; set AILORA_MASTER_KEY or AILORA_SEAL_KEY_PATH and restart',
      );
    }
    deps.gateway.unlockOrInitializeVault(deps.ensureVaultMasterKey());
  };

  const modelConfigPayload = () => {
    const vaultStatus = deps.gateway.getVaultStatus();
    return {
      vault_unlocked: vaultStatus.vault_unlocked,
      configured_handles: vaultStatus.configured_handles,
      providers_v2: deps.gateway.getProvidersV2Config(),
    };
  };

  app.get('/api/models/config', (c) => {
    return c.json(modelConfigPayload());
  });

  app.put('/api/models/config', async (c) => {
    const body = await parseJsonRequest(c, ModelConfigSaveSchema);
    ensureVaultUnlocked();
    const priorProviders = deps.gateway.getProvidersV2Config().providers;
    let nextV2: ProvidersConfigV2;
    if (body.providers_v2 !== undefined) {
      nextV2 = body.providers_v2;
    } else if (body.studio !== undefined) {
      // Deprecated compatibility alias: lossless conversion (media/profiles/tiers preserved)
      // followed by the same schema + outbound validation as canonical providers_v2.
      nextV2 = synthesizeProvidersV2FromStudio(body.studio);
    } else {
      throw new AiloraError('ERR_VALIDATION', 'Model configuration payload is required');
    }
    const saved = await deps.gateway.updateProvidersV2Config(nextV2);
    const activeHandles = new Set<string>([
      ...saved.providersV2.providers.map((p) => p.credentialHandle),
      ...(saved.providersV2.mediaGeneration?.credentialHandle
        ? [saved.providersV2.mediaGeneration.credentialHandle]
        : []),
    ]);
    if (body.inline_secrets) {
      for (const [handle, secret] of Object.entries(body.inline_secrets)) {
        // Persist inline secrets only for handles that survived validation in the saved config.
        if (!activeHandles.has(handle)) continue;
        const clean = secret.trim();
        if (clean) {
          deps.gateway.setCredential(handle, clean);
        }
      }
    }
    const personalHandles = new Set(
      (
        deps.db.prepare('SELECT credential_handle FROM personal_vault_items').all() as Array<{
          credential_handle: string;
        }>
      ).map((r) => r.credential_handle),
    );
    const removedHandles: string[] = [];
    for (const prevPrv of priorProviders) {
      if (
        !activeHandles.has(prevPrv.credentialHandle) &&
        !personalHandles.has(prevPrv.credentialHandle) &&
        deps.gateway.getVaultStatus().configured_handles.includes(prevPrv.credentialHandle)
      ) {
        if (deps.gateway.deleteCredential(prevPrv.credentialHandle)) {
          removedHandles.push(prevPrv.credentialHandle);
        }
      }
    }
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'interaction',
        action: 'models.config.updated',
        targetRef: `providers:${saved.providersV2.providers.length}`,
        metadata: {
          primaryModelRef: saved.providersV2.assignments.primaryModelRef,
          providerCount: saved.providersV2.providers.length,
          ...(removedHandles.length > 0 ? { removedHandles } : {}),
        },
        timestamp: nowIso,
      });
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true, ...modelConfigPayload() });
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

  app.get('/api/steward/jobs', (c) => {
    const rawLimit = Number.parseInt(c.req.query('limit') ?? '50', 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, rawLimit)) : 50;
    const items = listStewardJobs(deps.db, { limit });
    return c.json({ items });
  });

  app.post('/api/steward/housekeeping', async (c) => {
    let rawBody: Record<string, unknown> = {};
    try {
      rawBody = (await c.req.json()) as Record<string, unknown>;
    } catch {
      rawBody = {};
    }
    const opts = z.object({ dry_run: z.boolean().optional() }).strict().parse(rawBody);
    const nowIso = new Date().toISOString();
    const housekeepingJob = await withStewardJob(
      deps.db,
      {
        jobType: 'housekeeping',
        dryRun: opts.dry_run === true,
        leaseMs: 15 * 60 * 1000,
        nowMs: Date.parse(nowIso),
      },
      () =>
        runNightlyHousekeeping({
          db: deps.db,
          dataDir: workspaceDataDir,
          dryRun: opts.dry_run === true,
        }),
    );
    const report = housekeepingJob.result;
    if (!report) {
      return c.json(
        { ok: false, skipped_reason: housekeepingJob.skippedReason ?? 'lease_held' },
        409,
      );
    }
    if (!report.dryRun) {
      deps.projector.syncIdentityDocs({
        displayName: loadCharacterState(deps.db).character.display_name,
      });
      const reminderJob = await withStewardJob(
        deps.db,
        {
          jobType: 'trash_reminders',
          leaseMs: 10 * 60 * 1000,
          nowMs: Date.parse(nowIso),
        },
        () =>
          createTrashExpiryReminders({
            db: deps.db,
            gate: deps.attentionGate,
            threadId: 'thread_main',
          }),
      );
      try {
        deps.projector.exportMarkdownFiles(
          workspaceDataDir,
          new Date().toISOString(),
          resolveUserTimeZone(deps.db),
        );
      } catch {
        // Hourly safety-net export will retry.
      }
      void reminderJob;
      deps.wsHub.flushPendingEvents();
    }
    return c.json({ ok: true, report });
  });

  app.get('/api/steward/route-metrics', (c) => {
    return c.json(summarizeRouteMetrics(deps.db));
  });

  app.get('/api/steward/entropy', (c) => {
    return c.json(getEntropyMetrics(deps.db, workspaceDataDir));
  });

  app.get('/api/steward/handoffs', (c) => {
    const threadId = c.req.query('thread_id') ?? 'thread_main';
    const items = new HandoffStore(deps.db).listForThread(threadId).map((item) => ({
      id: item.id,
      run_id: item.run_id,
      parent_run_id: item.parent_run_id,
      thread_id: item.thread_id,
      title: item.title,
      status: item.status,
      presentation_text: item.presentation_text,
      content_hash: item.content_hash,
      acceptance: item.acceptance,
      freshness_json: item.freshness_json,
      suggested_delivery: item.suggested_delivery,
      decision: item.decision,
      delivery_status: item.delivery_status,
      decided_at: item.decided_at,
      delivered_at: item.delivered_at,
      created_at: item.created_at,
      updated_at: item.updated_at,
    }));
    return c.json({ items });
  });

  app.get('/api/skills', (c) => {
    const steward = new SkillSteward(deps.db);
    return c.json({ items: steward.syncRegistry(workspaceDataDir) });
  });

  app.post('/api/skills/audit', async (c) => {
    const nowIso = new Date().toISOString();
    const steward = new SkillSteward(deps.db);
    const job = await withStewardJob(
      deps.db,
      {
        jobType: 'skill_audit',
        leaseMs: 10 * 60 * 1000,
        nowMs: Date.parse(nowIso),
      },
      () => steward.audit(workspaceDataDir, nowIso),
    );
    if (!job.result) {
      return c.json({ ok: false, skipped_reason: job.skippedReason ?? 'lease_held' }, 409);
    }
    return c.json(job.result);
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

  type RawMcpRow = {
    id: string;
    name: string;
    transport: string;
    endpoint_or_cmd: string;
    manifest_sha256: string;
    allowlist_json: string;
    tool_policies_json: string;
    enabled: number;
    created_at: string;
    updated_at: string;
  };
  const formatMcpRow = (r: RawMcpRow) => {
    const policies = safeJsonParse<Record<string, unknown>>(r.tool_policies_json);
    return {
      ...r,
      enabled: r.enabled === 1,
      allowlist: safeJsonParse<string[]>(r.allowlist_json),
      auth_mode: typeof policies['auth_mode'] === 'string' ? policies['auth_mode'] : undefined,
      policies,
    };
  };

  app.get('/api/mcp-servers', (c) => {
    const rows = deps.db
      .prepare('SELECT * FROM mcp_servers ORDER BY created_at DESC')
      .all() as RawMcpRow[];
    return c.json({
      items: rows.map(formatMcpRow),
    });
  });

  app.post('/api/mcp-servers', async (c) => {
    const body = await parseJsonRequest(
      c,
      z
        .object({
          name: z.string().min(1).max(80),
          transport: z.enum(['streamable_http', 'stdio_sandbox']).default('streamable_http'),
          endpoint_or_cmd: z.string().min(1).max(1024),
          protocol_version: z
            .string()
            .regex(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/)
            .optional(),
          stateless: z.boolean().default(true),
          args: z.array(z.string().min(1).max(240)).max(32).optional(),
          allowlist: z.array(z.string().min(1).max(200)).max(24).optional(),
          auth_mode: z.enum(['none', 'surrogate_header', 'oauth2_pkce']).default('none'),
          oauth: z
            .object({
              resource_indicator: z.string().url(),
              protected_resource_metadata_url: z.string().url().optional(),
              scopes: z.array(z.string().min(1).max(120)).max(32),
              pkce_s256: z.literal(true),
            })
            .strict()
            .optional(),
          elicitation_policy: z.enum(['deny', 'approval_gated']).default('approval_gated'),
          credential_handle: CredentialHandleSchema.optional(),
          default_risk_tier: z.enum(['low', 'medium', 'high']).default('medium'),
          manifest_sha256: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        })
        .strict(),
    );
    if (body.auth_mode === 'oauth2_pkce' && !body.oauth) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'oauth configuration with pkce_s256=true is required for oauth2_pkce mode',
      );
    }
    if (body.auth_mode === 'oauth2_pkce' && body.transport !== 'streamable_http') {
      throw new AiloraError('ERR_VALIDATION', 'OAuth 2.1 PKCE is supported for HTTP MCP servers');
    }

    let derivedHosts = body.allowlist ?? [];
    if (body.transport === 'streamable_http') {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(body.endpoint_or_cmd);
      } catch {
        throw new AiloraError('ERR_VALIDATION', 'Invalid MCP HTTP endpoint URL');
      }
      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        throw new AiloraError('ERR_VALIDATION', 'MCP HTTP endpoint must use http or https');
      }
      if (derivedHosts.length === 0) {
        derivedHosts = [parsedUrl.hostname.toLowerCase()];
      }
    }

    const id = `mcp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    const manifestHash =
      body.manifest_sha256 ??
      createHash('sha256')
        .update(`${body.transport}:${body.endpoint_or_cmd}`, 'utf8')
        .digest('hex');
    const policiesJson = JSON.stringify({
      auth_mode: body.auth_mode,
      default_risk_tier: body.default_risk_tier,
      elicitation_policy: body.elicitation_policy,
      stateless: body.stateless,
      ...(body.protocol_version ? { protocol_version: body.protocol_version } : {}),
      ...(body.args && body.args.length > 0 ? { args: body.args } : {}),
      ...(body.oauth ? { oauth: body.oauth } : {}),
      ...(body.credential_handle ? { credential_handles: [body.credential_handle] } : {}),
    });

    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO mcp_servers (
             id, name, transport, endpoint_or_cmd, manifest_sha256,
             allowlist_json, tool_policies_json, enabled, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          body.name.trim(),
          body.transport,
          body.endpoint_or_cmd.trim(),
          manifestHash,
          JSON.stringify(derivedHosts),
          policiesJson,
          nowIso,
          nowIso,
        );
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'capabilities',
        action: 'mcp.server.added',
        targetRef: id,
        metadata: { name: body.name.trim(), transport: body.transport },
        timestamp: nowIso,
      });
    });

    const created = deps.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as RawMcpRow;
    return c.json(formatMcpRow(created), 201);
  });

  app.patch('/api/mcp-servers/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(
      c,
      z
        .object({
          enabled: z.boolean().optional(),
          name: z.string().min(1).max(80).optional(),
          allowlist: z.array(z.string().min(1).max(200)).max(24).optional(),
        })
        .strict(),
    );
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const existing = deps.db
        .prepare('SELECT id, name, enabled, allowlist_json FROM mcp_servers WHERE id = ?')
        .get(id) as
        { id: string; name: string; enabled: number; allowlist_json: string } | undefined;
      if (!existing) throw new AiloraError('ERR_NOT_FOUND', `MCP server "${id}" not found`);
      deps.db
        .prepare(
          'UPDATE mcp_servers SET enabled = ?, name = ?, allowlist_json = ?, updated_at = ? WHERE id = ?',
        )
        .run(
          body.enabled !== undefined ? (body.enabled ? 1 : 0) : existing.enabled,
          body.name?.trim() ?? existing.name,
          body.allowlist ? JSON.stringify(body.allowlist) : existing.allowlist_json,
          nowIso,
          id,
        );
    });
    const updated = deps.db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as RawMcpRow;
    return c.json(formatMcpRow(updated));
  });

  app.delete('/api/mcp-servers/:id', (c) => {
    const id = c.req.param('id');
    const res = deps.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
    if (res.changes === 0) throw new AiloraError('ERR_NOT_FOUND', `MCP server "${id}" not found`);
    return c.json({ ok: true, id });
  });

  app.post('/api/mcp-servers/:id/inspect', async (c) => {
    const id = c.req.param('id');
    if (!deps.mcpInspect) {
      throw new AiloraError('ERR_INTERNAL', 'MCP runtime inspection is unavailable');
    }
    const result = await deps.mcpInspect(id);
    return c.json(result);
  });

  app.post('/api/mcp-servers/:id/oauth/start', async (c) => {
    if (!deps.mcpOAuthStart) {
      throw new AiloraError('ERR_INTERNAL', 'MCP OAuth runtime is unavailable');
    }
    const body = await parseJsonRequest(c, McpOAuthStartSchema);
    const result = await deps.mcpOAuthStart(c.req.param('id'), body.redirect_uri);
    return c.json(result);
  });

  app.post('/api/mcp-servers/:id/oauth/callback', async (c) => {
    if (!deps.mcpOAuthComplete) {
      throw new AiloraError('ERR_INTERNAL', 'MCP OAuth runtime is unavailable');
    }
    const body = await parseJsonRequest(
      c,
      z
        .object({
          state: z.string().min(8).max(256),
          code: z.string().min(1).max(4096),
        })
        .strict(),
    );
    const result = await deps.mcpOAuthComplete(c.req.param('id'), body);
    appendAuditLog(deps.db, {
      actor: c.get('session')?.deviceId ?? 'user',
      plane: 'capabilities',
      action: 'mcp.oauth.completed',
      targetRef: c.req.param('id'),
      metadata: { token_handle: result.token_handle, expires_in: result.expires_in },
      timestamp: new Date().toISOString(),
    });
    return c.json(result);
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
    const inferred = inferModelCapabilities({
      provider: body.provider,
      modelId: body.model_id.trim(),
      ...(baseUrl ? { baseUrl } : {}),
      ...(body.api_protocol !== undefined ? { apiProtocol: body.api_protocol } : {}),
    });
    const candidate = {
      provider: body.provider,
      modelId: body.model_id.trim(),
      credentialHandle: credHandle,
      ...(baseUrl ? { baseUrl } : {}),
      ...(body.allow_private_host ? { allowPrivateHost: true } : {}),
      ...(body.api_protocol !== undefined ? { apiProtocol: body.api_protocol } : {}),
      ...(body.reasoning_effort !== undefined ? { reasoningEffort: body.reasoning_effort } : {}),
      contextWindow: inferred.contextWindow,
      maxOutputTokens: inferred.maxOutputTokens,
      capabilities: inferred.capabilities,
      // Leave custom overrides empty so runtime/UI use the live catalog (effective dates and
      // peak-hour windows) instead of freezing a snapshot as a custom override.
      inputCostPer1M: 0,
      outputCostPer1M: 0,
    };
    const nextCatalog = {
      ...deps.gateway.getCatalog(),
      balanced: [candidate],
      fast_cheap: [candidate],
      deep: [candidate],
    };
    // Keep the editable studio profiles in sync with the onboarding quick-setup choice,
    // including inferred model metadata (context window / output budget / capabilities) so
    // readiness checks and worker runs use the selected model instead of stale Day-0 defaults.
    await deps.gateway.updateProvidersV2Config(
      synthesizeProvidersV2FromStudio(synthesizeStudioFromCatalog(nextCatalog)),
    );
    return c.json({ ok: true, ...modelConfigPayload() });
  });

  app.post('/api/models/test', async (c) => {
    const raw = await c.req.text();
    const parsedBody = raw.trim()
      ? safeJsonParse(raw, TestModelRequestSchema)
      : TestModelRequestSchema.parse({});
    const result = await deps.gateway.testConnection({
      profileId: parsedBody.profile_id,
      provider: parsedBody.provider,
      apiProtocol: parsedBody.api_protocol,
      modelId: parsedBody.model_id,
      credentialHandle: parsedBody.credential_handle,
      apiKey: parsedBody.api_key,
      baseUrl: parsedBody.base_url,
      allowPrivateHost: parsedBody.allow_private_host,
      reasoningEffort: parsedBody.reasoning_effort,
    });
    return c.json(result);
  });

  app.get('/api/settings/catalog', (c) => {
    return c.json(deps.gateway.getBundledCatalogInfo());
  });

  app.get('/api/personal-vault', (c) => {
    const items = deps.db
      .prepare(
        `SELECT id, name, site_url, username, credential_handle, notes, created_at, updated_at
         FROM personal_vault_items
         ORDER BY updated_at DESC`,
      )
      .all();
    return c.json({
      vault_unlocked: deps.gateway.getVaultStatus().vault_unlocked,
      items,
    });
  });

  app.post('/api/personal-vault', async (c) => {
    const body = await parseJsonRequest(c, PersonalVaultCreateSchema);
    ensureVaultUnlocked();
    const id = `pvi_${randomUUID().slice(0, 12)}`;
    const handle = `cred://pvault_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const nowIso = new Date().toISOString();

    deps.gateway.setCredential(handle, body.secret);
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `INSERT INTO personal_vault_items (
             id, name, site_url, username, credential_handle, notes, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          body.name.trim(),
          (body.site_url ?? '').trim(),
          (body.username ?? '').trim(),
          handle,
          body.notes ? body.notes.trim() : null,
          nowIso,
          nowIso,
        );
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'vault',
        action: 'personal_vault.created',
        targetRef: id,
        metadata: { name: body.name.trim(), site_url: (body.site_url ?? '').trim() },
        timestamp: nowIso,
      });
    });

    const created = deps.db
      .prepare(
        'SELECT id, name, site_url, username, credential_handle, notes, created_at, updated_at FROM personal_vault_items WHERE id = ?',
      )
      .get(id);
    return c.json({ item: created }, 201);
  });

  app.patch('/api/personal-vault/:id', async (c) => {
    const id = c.req.param('id');
    const body = await parseJsonRequest(c, PersonalVaultUpdateSchema);
    const existing = deps.db.prepare('SELECT * FROM personal_vault_items WHERE id = ?').get(id) as
      | {
          id: string;
          name: string;
          site_url: string;
          username: string;
          credential_handle: string;
          notes: string | null;
        }
      | undefined;
    if (!existing) {
      throw new AiloraError('ERR_NOT_FOUND', `Personal vault entry "${id}" not found`);
    }

    ensureVaultUnlocked();
    if (body.secret !== undefined) {
      deps.gateway.setCredential(existing.credential_handle, body.secret);
    }

    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db
        .prepare(
          `UPDATE personal_vault_items
           SET name = ?, site_url = ?, username = ?, notes = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          body.name !== undefined ? body.name.trim() : existing.name,
          body.site_url !== undefined ? body.site_url.trim() : existing.site_url,
          body.username !== undefined ? body.username.trim() : existing.username,
          body.notes !== undefined
            ? body.notes === null
              ? null
              : body.notes.trim()
            : existing.notes,
          nowIso,
          id,
        );
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'vault',
        action: 'personal_vault.updated',
        targetRef: id,
        metadata: { rotated_secret: body.secret !== undefined },
        timestamp: nowIso,
      });
    });

    const updated = deps.db
      .prepare(
        'SELECT id, name, site_url, username, credential_handle, notes, created_at, updated_at FROM personal_vault_items WHERE id = ?',
      )
      .get(id);
    return c.json({ item: updated });
  });

  app.delete('/api/personal-vault/:id', (c) => {
    const id = c.req.param('id');
    const existing = deps.db
      .prepare('SELECT id, credential_handle FROM personal_vault_items WHERE id = ?')
      .get(id) as { id: string; credential_handle: string } | undefined;
    if (!existing) {
      throw new AiloraError('ERR_NOT_FOUND', `Personal vault entry "${id}" not found`);
    }

    ensureVaultUnlocked();
    deps.gateway.deleteCredential(existing.credential_handle);
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      deps.db.prepare('DELETE FROM personal_vault_items WHERE id = ?').run(id);
      appendAuditLog(deps.db, {
        actor: c.get('session')?.deviceId ?? 'user',
        plane: 'vault',
        action: 'personal_vault.deleted',
        targetRef: id,
        timestamp: nowIso,
      });
    });
    return c.json({ ok: true, id });
  });

  registerProtectedAuthRoutes(app, routeDeps);
  registerAttentionRoutes(app, routeDeps);
  registerBrowserRoutes(app, routeDeps);
  registerPermissionsRoutes(app, routeDeps);
  registerSystemRoutes(app, routeDeps, drainState);
  registerRunsRoutes(app, routeDeps);
  registerUsageSyncRoutes(app, routeDeps);
  registerBackupRoutes(app, routeDeps);

  registerGoalsRoutinesRoutes(app, routeDeps);
  registerBoardsRoutes(app, routeDeps);
  registerLibraryRoutes(app, routeDeps);
  registerIdentityMemoryRoutes(app, routeDeps);
  registerSearchRoutes(app, routeDeps);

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
          const progressSnapshot = deps.progress?.getSnapshot();
          ws.send(
            JSON.stringify(
              progressSnapshot
                ? {
                    kind: 'progress.state',
                    state: progressSnapshot.state,
                    updated_at: progressSnapshot.updatedAt,
                    active_run_id: progressSnapshot.activeRunId,
                  }
                : deps.wsHub.getProgressFrame(),
            ),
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

  // Chrome/Edge MV3 extension bridge: pairing token is verified inside the first `hello` frame.
  app.get(
    '/browser-bridge',
    upgradeWebSocket(() => {
      let tokenId: string | null = null;
      const detach = () => {
        if (tokenId && deps.browserSessionManager) {
          deps.browserSessionManager.bridge.detachConnection(tokenId);
        }
      };
      return {
        onMessage(evt, ws) {
          if (!deps.browserSessionManager) {
            ws.send(
              JSON.stringify({
                type: 'error',
                code: 'ERR_BROWSER_BRIDGE_UNAVAILABLE',
                message: 'Browser session manager is not attached',
              }),
            );
            return;
          }
          let raw: unknown;
          try {
            raw = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data));
          } catch {
            return;
          }
          if (!tokenId) {
            const hello = BrowserBridgeHelloSchema.safeParse(raw);
            if (!hello.success) {
              ws.send(
                JSON.stringify({
                  type: 'error',
                  code: 'ERR_AUTH_UNAUTHENTICATED',
                  message: 'Send a hello frame with pairing token first',
                }),
              );
              return;
            }
            const verified = deps.browserSessionManager.bridge.verifyToken(hello.data.token);
            if (!verified) {
              ws.send(
                JSON.stringify({
                  type: 'error',
                  code: 'ERR_AUTH_UNAUTHENTICATED',
                  message: 'Invalid or expired pairing token',
                }),
              );
              ws.close(1008, 'Unauthorized');
              return;
            }
            tokenId = verified;
            deps.browserSessionManager.bridge.attachConnection(tokenId, (frame) => {
              ws.send(JSON.stringify(frame));
            });
            return;
          }
          deps.browserSessionManager.bridge.handleClientFrame(tokenId, raw);
        },
        onClose: detach,
        onError: detach,
      };
    }),
  );

  // Internal loopback-only drain hook (`POST /internal/admin/drain`) — stops accepting work & flushes WAL.
  app.post('/internal/admin/drain', (c) => {
    const incoming = (
      c.env as
        | { readonly incoming?: { readonly socket?: { readonly remoteAddress?: string } } }
        | undefined
    )?.incoming;
    let loopback: boolean;
    if (incoming?.socket) {
      const rawAddr = incoming.socket.remoteAddress ?? '';
      const addr = rawAddr.startsWith('::ffff:') ? rawAddr.slice(7) : rawAddr;
      loopback = !c.req.header('x-forwarded-for') && (addr === '127.0.0.1' || addr === '::1');
    } else {
      // In-process app.request() tests have no Node socket; require an explicit loopback Host
      // and still reject forwarded headers. Live server requests always use the socket branch.
      const hostHeader = (
        c.req.header('host') ??
        (() => {
          try {
            return new URL(c.req.url).host;
          } catch {
            return '';
          }
        })()
      ).toLowerCase();
      const hostname = hostHeader.startsWith('[')
        ? hostHeader.slice(0, hostHeader.indexOf(']') + 1)
        : (hostHeader.split(':')[0] ?? '');
      loopback =
        !c.req.header('x-forwarded-for') &&
        (hostname === 'localhost' ||
          hostname === '127.0.0.1' ||
          hostname === '[::1]' ||
          hostname === '::1');
    }
    if (!loopback) {
      return c.json(
        new AiloraError('ERR_AUTH_FORBIDDEN', 'Internal drain is loopback-only').toEnvelope(
          `tr_${randomUUID()}`,
        ),
        403,
      );
    }
    drainState.draining = true;
    let checkpointed = false;
    try {
      deps.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      checkpointed = true;
    } catch {
      checkpointed = false;
    }
    setImmediate(() => deps.onDrain?.());
    return c.json({ draining: true, checkpointed, note: 'Internal drain accepted.' });
  });

  registerCheckpointRoutes(app, {
    db: deps.db,
    runStore: deps.runStore,
    approvalGate: deps.approvalGate,
    ...(deps.progress ? { progress: deps.progress } : {}),
    ...(deps.onRunResumed
      ? { onRunResumed: deps.onRunResumed }
      : deps.onApprovalDecided
        ? { onRunResumed: () => deps.onApprovalDecided?.({ status: 'approved' }) }
        : {}),
    wsHub: deps.wsHub,
  });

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
