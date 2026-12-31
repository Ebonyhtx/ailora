import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, type BigIntStats } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { createNodeWebSocket, type NodeWebSocket } from '@hono/node-ws';
import type { Logger } from 'pino';

import {
  AiloraError,
  BrowserBridgeClientFrameSchema,
  BrowserBridgeHelloSchema,
  WsClientFrameSchema,
  safeJsonParse,
  type AgentProfileCard,
  type BrowserBridgeServerFrame,
  type DiskHealth,
  type EmailAuthVerdict,
  type EmailProvider,
  type EmailTestConnectionInput,
  type EmailTestConnectionResult,
  type HostExternalAgentsResponse,
  type LitestreamHealth,
  type McpOAuthStartResponse,
  type BundlePreviewMode,
  type SandboxRuntimeStatus,
  type WsServerFrame,
} from '@ailora/protocol';
import { ConnectorPolicyStore, PreapprovalStore, type ApprovalGate } from '../approval/index.js';
import { appendAuditLog, appendEventLog, PluginService, withImmediateTx } from '../db/index.js';

import type { ThreadProgressCoordinator } from './progress.js';
import { type ModelGateway } from '../llm/index.js';
import {
  RoutineScheduler,
  type BrowserSessionManager,
  type HostAgentInstaller,
  type HostAgentLoginManager,
  type QuiesceRunSandboxJobsFn,
  type RunnerRegistry,
  type RunStore,
  type SameHostRunnerManager,
} from '../orchestrator/index.js';
import {
  getDiskHealth,
  NOT_CONFIGURED_LITESTREAM,
  type AttentionGate,
  type IdentityAndMarkdownProjector,
  type MemorySteward,
} from '../steward/index.js';
import type { AuthAndPairingService } from './auth.js';

import { createAiloraLogger } from './logger.js';
import { registerCheckpointRoutes } from './checkpoint-routes.js';
import { registerBundleRoutes } from './routes/bundle-routes.js';
import { BundlePreviewService, redactBundlePreviewPath } from './bundle-preview.js';
import {
  isBundleHostNamespace,
  matchBundleHost,
  type ParsedBundleOrigin,
} from '../config/bundle-origin.js';

import type { MainTurnRouter } from './main-turn-router.js';
import type { ThreadCascadeStopHook, ThreadInboxCoordinator } from './thread-inbox-coordinator.js';
import type { RunControlFn } from './tools.js';
import type { RealtimeWsHub, WsSendSink } from './ws-hub.js';
import {
  getBearerToken,
  readSessionCookieToken,
  type HonoEnv,
  type InteractionRouteDeps,
} from './routes/shared.js';
import { registerProtectedAuthRoutes, registerPublicAuthRoutes } from './routes/auth-routes.js';
import { registerDeskBootstrapRoutes } from './routes/desk-bootstrap-routes.js';
import {
  appendVaryHeader,
  bufferToBodyView,
  compressTextBuffer,
  MAX_COMPRESS_BYTES,
  MIN_COMPRESS_BYTES,
  negotiateHttpEncoding,
} from './http-compression.js';
import {
  registerPublicRunnerRoutes,
  registerRunnerRoutes,
  registerRunnerWebSocketRoutes,
} from './routes/runner-routes.js';
import { registerAttentionRoutes } from './routes/attention-routes.js';
import {
  registerBrowserLiveWebSocketRoutes,
  registerBrowserRoutes,
} from './routes/browser-routes.js';
import { registerPermissionsRoutes } from './routes/permissions-routes.js';
import { registerSystemRoutes } from './routes/system-routes.js';
import { registerRunsRoutes } from './routes/runs-routes.js';
import { registerUsageSyncRoutes } from './routes/usage-sync-routes.js';
import { registerBackupRoutes } from './routes/backup-routes.js';
import { registerGoalsRoutinesRoutes } from './routes/goals-routines-routes.js';
import { registerBoardsRoutes } from './routes/boards-routes.js';
import { registerLibraryRoutes } from './routes/library-routes.js';
import { registerWorkspaceRoutes } from './routes/workspace-routes.js';
import { registerIdentityMemoryRoutes } from './routes/identity-memory-routes.js';
import { registerSearchRoutes } from './routes/search-routes.js';
import { readThreadMessagesPayload, registerThreadsRoutes } from './routes/threads-routes.js';
import { registerApprovalsRoutes } from './routes/approvals-routes.js';
import { registerSettingsCharRoutes } from './routes/settings-char-routes.js';
import { registerModelsRoutes } from './routes/models-routes.js';
import {
  registerEmailAccountRoutes,
  registerPublicEmailWebhookRoutes,
} from './routes/email-accounts-routes.js';
import { registerMcpRoutes } from './routes/mcp-routes.js';
import { registerPluginRoutes } from './routes/plugin-routes.js';
import { registerStewardRoutes } from './routes/steward-routes.js';
import { registerPushRoutes, type WebPushServicePort } from './routes/push-routes.js';
import { registerVoiceRoutes, type VoiceInteractionService } from './routes/voice-routes.js';
export { SESSION_COOKIE_NAME } from './routes/shared.js';
export type { HonoEnv } from './routes/shared.js';
export type { GoalAttentionMarker, GoalCurrentState } from './routes/goals-routines-routes.js';
export type { WebPushServicePort } from './routes/push-routes.js';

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
  /** Canonical public origin of this server (used for remote pairing URLs & QR codes). */
  readonly publicOrigin?: string | undefined;
  readonly allowedOrigins?: readonly string[] | undefined;
  readonly dataDir?: string | undefined;
  readonly staticDir?: string | undefined;
  readonly scheduler?: RoutineScheduler | undefined;
  readonly browserSessionManager?: BrowserSessionManager | undefined;
  /** Structural port for sender-account tests and signed inbound webhooks (implemented in capabilities). */
  readonly emailConnector?:
    | {
        testConnection(input: EmailTestConnectionInput): Promise<EmailTestConnectionResult>;
        verifyAndParseInboundWebhook?:
          | ((input: {
              readonly accountId: string;
              readonly rawBody: string | Uint8Array;
              readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
              readonly nowMs?: number | undefined;
            }) => Promise<{
              readonly ok: boolean;
              readonly httpStatus?: 400 | 401 | 404 | 502 | undefined;
              readonly reason?: string | undefined;
              readonly ignored?: boolean | undefined;
              readonly account?:
                | {
                    readonly id: string;
                    readonly provider: EmailProvider;
                    readonly address: string;
                    readonly bound_owner_emails: readonly string[];
                    readonly owner_auto_route: boolean;
                  }
                | undefined;
              readonly email?:
                | {
                    readonly provider: 'resend' | 'agentmail';
                    readonly providerEventId: string;
                    readonly svixId: string;
                    readonly emailMessageId: string | null;
                    readonly inReplyTo: string | null;
                    readonly references: readonly string[];
                    readonly fromAddress: string;
                    readonly toAddresses: readonly string[];
                    readonly subject: string;
                    readonly textBody: string;
                    readonly ownerNote: string;
                    readonly forwardedContent: string;
                    readonly snippet: string;
                    readonly attachments: ReadonlyArray<{
                      readonly filename: string;
                      readonly content_type: string;
                      readonly size: number;
                    }>;
                    readonly auth: {
                      readonly spf: EmailAuthVerdict;
                      readonly dkim: EmailAuthVerdict;
                      readonly dmarc: EmailAuthVerdict;
                      readonly allPass: boolean;
                    };
                    readonly autoSubmitted: boolean;
                    readonly receivedAt: string;
                  }
                | undefined;
            }>)
          | undefined;
      }
    | undefined;
  /** Optional observer hook (used by tests to await async inbound owner-email routing). */
  readonly onInboundEmailRouted?: ((routing: Promise<void>) => void) | undefined;
  readonly connectorPolicy?: ConnectorPolicyStore | undefined;
  readonly preapprovalStore?: PreapprovalStore | undefined;
  readonly sandboxReady?: boolean | undefined;
  /** Live cached probe snapshot (ADR-0066); takes precedence over static sandboxReady. */
  readonly sandboxStatus?: (() => SandboxRuntimeStatus) | undefined;
  /** Operational health snapshots (ADR-0068); defaults compute disk statfs and no Litestream. */
  readonly diskHealth?: (() => DiskHealth) | undefined;
  readonly litestreamStatus?: (() => LitestreamHealth) | undefined;
  readonly onDrain?: (() => void) | undefined;
  /** Secret required in `x-ailora-admin-secret` for `POST /internal/admin/drain` when configured (ADR-0111). */
  readonly adminDrainSecret?: string | undefined;
  readonly mcpInspect?:
    | ((serverId: string) => Promise<{
        readonly server_id: string;
        readonly name: string;
        readonly transport?: string | undefined;
        readonly tools: ReadonlyArray<{
          readonly name: string;
          readonly description?: string | undefined;
          readonly risk_tier: string;
          readonly disabled?: boolean | undefined;
          readonly read_only_hint?: boolean | undefined;
          readonly destructive_hint?: boolean | undefined;
          readonly input_schema?: Record<string, unknown> | undefined;
        }>;
      }>)
    | undefined;
  readonly mcpTest?:
    | ((serverId: string) => Promise<{
        readonly ok: true;
        readonly server_id: string;
        readonly name: string;
        readonly transport: string;
        readonly latency_ms: number;
        readonly runtime_status: {
          readonly state: 'connected' | 'idle' | 'disconnected' | 'error';
          readonly last_error?: string | undefined;
          readonly tool_count?: number | undefined;
          readonly last_used_at?: string | undefined;
          readonly connected_at?: string | undefined;
        };
        readonly tools: ReadonlyArray<{
          readonly name: string;
          readonly description?: string | undefined;
          readonly risk_tier: string;
          readonly disabled?: boolean | undefined;
          readonly read_only_hint?: boolean | undefined;
          readonly destructive_hint?: boolean | undefined;
          readonly input_schema?: Record<string, unknown> | undefined;
        }>;
      }>)
    | undefined;
  readonly mcpReconnect?:
    | ((serverId: string) => Promise<{
        readonly ok: true;
        readonly server_id: string;
        readonly name: string;
        readonly transport: string;
        readonly latency_ms: number;
        readonly runtime_status: {
          readonly state: 'connected' | 'idle' | 'disconnected' | 'error';
          readonly last_error?: string | undefined;
          readonly tool_count?: number | undefined;
          readonly last_used_at?: string | undefined;
          readonly connected_at?: string | undefined;
        };
        readonly tools: ReadonlyArray<{
          readonly name: string;
          readonly description?: string | undefined;
          readonly risk_tier: string;
          readonly disabled?: boolean | undefined;
          readonly read_only_hint?: boolean | undefined;
          readonly destructive_hint?: boolean | undefined;
          readonly input_schema?: Record<string, unknown> | undefined;
        }>;
      }>)
    | undefined;
  readonly mcpClose?: ((serverId: string) => Promise<void>) | undefined;
  readonly mcpCloseAll?: (() => Promise<void>) | undefined;
  readonly mcpRuntimeStatus?:
    | ((serverId: string) => {
        readonly state: 'connected' | 'idle' | 'disconnected' | 'error';
        readonly last_error?: string | undefined;
        readonly tool_count?: number | undefined;
        readonly last_used_at?: string | undefined;
        readonly connected_at?: string | undefined;
      })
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
  /** ADR-0071: optional hook when a root run is cancelled/rejected so external work stops. */
  readonly onRunCancelled?: ((runId: string, reason?: string) => void) | undefined;
  /** Quiesces retained persistent sandbox jobs for runs being cancelled/redone before reuse. */
  readonly quiesceRunSandboxJobs?: QuiesceRunSandboxJobsFn | undefined;
  /** ADR-0071/ADR-0099: outbound runner support (auto-enabled on safe transports unless disabled). */
  readonly runnerEnabled?: boolean | undefined;
  readonly runnerRegistry?: RunnerRegistry | undefined;
  /** True only for local loopback http:// deployments where runner ws:// loopback is allowed. */
  readonly allowInsecureLoopback?: boolean | undefined;
  /** Unified external runtime profile provider (ACP runners + configured A2A agents). */
  readonly runtimeProfiles?:
    (() => Promise<readonly AgentProfileCard[]> | readonly AgentProfileCard[]) | undefined;
  /** ADR-0099 / ADR-0102: read-only CLI detector, 1-click installer, headless login, and same-host runner. */
  readonly detectHostAgents?:
    | ((options?: {
        readonly forceRefresh?: boolean | undefined;
      }) => Promise<HostExternalAgentsResponse>)
    | undefined;
  readonly hostAgentInstaller?: HostAgentInstaller | undefined;
  readonly hostAgentLogin?: HostAgentLoginManager | undefined;
  readonly sameHostRunner?: SameHostRunnerManager | undefined;
  readonly clearHostAgentCredentials?: (() => void) | undefined;
  readonly invalidateHostAgents?: (() => void) | undefined;
  readonly onHeartbeatSettingsChanged?: (() => void) | undefined;
  readonly progress?: ThreadProgressCoordinator | undefined;
  readonly pluginFetchArchive?:
    ((input: { readonly url: string; readonly sha256: string }) => Promise<Buffer>) | undefined;
  /** ADR-0069: parsed per-bundle base origin; absent means honest opaque-fallback degradation. */
  readonly bundleOrigin?: ParsedBundleOrigin | undefined;
  readonly bundlePreviewMode?: BundlePreviewMode | undefined;
  readonly bundlePreviewSecret?: string | undefined;
  readonly bundleMainOrigin?: string | undefined;
  /** Explicit additional trusted frame-ancestors (e.g. loopback aliases on the same port). */
  readonly bundleFrameAncestors?: readonly string[] | undefined;
  /** Stops active zero-Docker local exec jobs before reset/restore deletes data dirs. */
  readonly localExecCancelAll?: (() => Promise<void>) | undefined;
  /** ADR-0095: optional local voice input sidecar service. */
  readonly voiceService?: VoiceInteractionService | undefined;
  /** ADR-0120: optional PWA Web Push / VAPID delivery service port. */
  readonly webPush?: WebPushServicePort | undefined;
  /** ADR-0123: Lane 1 async inbox coordinator (`POST /api/threads/:id/messages` 202 Accepted & sidepanel ack). */
  readonly inboxCoordinator?: ThreadInboxCoordinator | undefined;
  /** ADR-0123: cascading stop hook for active thread subagents/jobs on Stop, `/stop`, thread delete, or Day-0 reset. */
  readonly onCascadeStopThread?: ThreadCascadeStopHook | undefined;
  /** ADR-0123: wakes/resumes a paused/awaiting subagent when approval `changes_requested` injects an instruction. */
  readonly onSubagentInstruction?:
    | ((info: {
        readonly threadId: string;
        readonly runId: string;
        readonly messageId: string;
      }) => void)
    | undefined;
}

// ADR-0097: Safe read-only Brotli/Gzip compression for `/api/*` JSON responses.
// Explicitly excludes auth/pairing/ticket/vault/backup/email/capability-token routes
// as defense-in-depth against compression side channels (BREACH).
export function isCompressionExcludedApiPath(rawPath: string): boolean {
  const p = rawPath.toLowerCase().replace(/\/+$/, '') || '/';
  return (
    p === '/api/fs' ||
    p.startsWith('/api/fs/') ||
    p === '/api/auth' ||
    p.startsWith('/api/auth/') ||
    p === '/api/pairing' ||
    p.startsWith('/api/pairing/') ||
    p === '/api/ws-ticket' ||
    p.startsWith('/api/ws-ticket/') ||
    p === '/api/vault' ||
    p.startsWith('/api/vault/') ||
    p === '/api/personal-vault' ||
    p.startsWith('/api/personal-vault/') ||
    p === '/api/backup' ||
    p.startsWith('/api/backup/') ||
    p === '/api/email-accounts' ||
    p.startsWith('/api/email-accounts/') ||
    p === '/api/mailbox' ||
    p.startsWith('/api/mailbox/') ||
    p === '/api/webhooks' ||
    p.startsWith('/api/webhooks/') ||
    p === '/api/models/credentials' ||
    p.startsWith('/api/models/credentials/') ||
    p === '/api/models/vault' ||
    p.startsWith('/api/models/vault/') ||
    p === '/api/runner/pairing' ||
    p.startsWith('/api/runner/pairing/') ||
    p === '/api/runner/host-agents' ||
    p.startsWith('/api/runner/host-agents/') ||
    p === '/api/runner/local-host' ||
    p.startsWith('/api/runner/local-host/') ||
    p === '/api/bundle-preview' ||
    p.startsWith('/api/bundle-preview/') ||
    p === '/api/push' ||
    p.startsWith('/api/push/') ||
    (p.startsWith('/api/library/') && p.endsWith('/bundle-preview'))
  );
}

/**
 * Checks RFC 9111 Cache-Control directive token presence (case-insensitive),
 * skipping quoted-string parameter values so embedded text never causes false matches.
 */
function hasCacheControlDirective(headerValue: string, targetDirective: string): boolean {
  const target = targetDirective.toLowerCase();
  let i = 0;
  const len = headerValue.length;
  while (i < len) {
    while (
      i < len &&
      (headerValue[i] === ',' || headerValue[i] === ' ' || headerValue[i] === '\t')
    ) {
      i += 1;
    }
    if (i >= len) break;
    const tokenStart = i;
    while (
      i < len &&
      headerValue[i] !== ',' &&
      headerValue[i] !== '=' &&
      headerValue[i] !== ' ' &&
      headerValue[i] !== '\t'
    ) {
      i += 1;
    }
    const token = headerValue.slice(tokenStart, i).toLowerCase();
    if (token === target) return true;
    let inQuotes = false;
    while (i < len) {
      const ch = headerValue[i];
      if (inQuotes) {
        if (ch === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === '"') {
          inQuotes = false;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        i += 1;
        break;
      }
      i += 1;
    }
  }
  return false;
}

export function appendNoTransformCacheControl(existing: string | null): string {
  if (existing === null) return 'no-transform';
  const trimmed = existing.trim();
  if (!trimmed) return 'no-transform';
  if (hasCacheControlDirective(trimmed, 'no-transform')) return existing;
  const cleaned = trimmed.replace(/,+\s*$/, '');
  return cleaned ? `${cleaned}, no-transform` : 'no-transform';
}

function setResponseHeaderSafe(c: { res: Response }, name: string, value: string): void {
  try {
    c.res.headers.set(name, value);
  } catch {
    if (c.res.status < 200 || c.res.status > 599) return;
    const headers = new Headers(c.res.headers);
    headers.set(name, value);
    const body =
      c.res.status === 204 || c.res.status === 205 || c.res.status === 304 ? null : c.res.body;
    c.res = new Response(body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers,
    });
    // Hono's `c.res` setter merges prior `this.#res.headers` back onto the replacement Response;
    // the replacement Response now has mutable headers, so apply the target header directly.
    c.res.headers.set(name, value);
  }
}

export function createInteractionApp(deps: CreateInteractionAppDeps): {
  readonly app: Hono<HonoEnv>;
  readonly injectWebSocket: NodeWebSocket['injectWebSocket'];
  readonly closeWebSockets: () => void;
} {
  const logger = deps.logger ?? createAiloraLogger({ level: 'silent' });
  const workspaceDataDir = deps.dataDir
    ? resolve(deps.dataDir)
    : mkdtempSync(join(tmpdir(), 'ailora-app-data-'));
  mkdirSync(workspaceDataDir, { recursive: true });
  try {
    new PluginService(deps.db, workspaceDataDir).ensureMigrated();
  } catch {
    // Older test harnesses might create tables lazily; routes still fail closed on missing tables.
  }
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
  const { upgradeWebSocket, injectWebSocket, wss } = createNodeWebSocket({ app });
  // Enforce a hard receiver-side frame ceiling before `ws` buffers large untrusted payloads (ADR-0111).
  (wss.options as { maxPayload?: number }).maxPayload = 9 * 1024 * 1024;
  const closeWebSockets = () => {
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // Ignore already-closed sockets.
      }
    }
  };
  const bundlePreview = new BundlePreviewService({
    db: deps.db,
    dataDir: workspaceDataDir,
    ...(deps.bundleOrigin !== undefined ? { baseOrigin: deps.bundleOrigin } : {}),
    mode: deps.bundlePreviewMode ?? 'auto',
    secret: deps.bundlePreviewSecret ?? randomBytes(32).toString('hex'),
    ...(deps.bundleMainOrigin !== undefined ? { configuredMainOrigin: deps.bundleMainOrigin } : {}),
    ...(deps.bundleFrameAncestors !== undefined
      ? { configuredFrameAncestors: deps.bundleFrameAncestors }
      : {}),
  });

  app.use('*', async (c, next) => {
    const traceId = c.req.header('x-trace-id') ?? `tr_${randomUUID()}`;
    c.set('traceId', traceId);
    const start = performance.now();
    await next();
    const resHeaders = c.res.headers;
    const bundleBaseHost = bundlePreview.primaryBaseHost;
    const isBundleSurface =
      (bundleBaseHost ? isBundleHostNamespace(c.req.header('host'), bundleBaseHost) : false) ||
      c.req.path === '/bundle-preview' ||
      c.req.path.startsWith('/bundle-preview/');
    if (isBundleSurface) {
      // Bundle preview responses own their CSP/frame headers; never apply main-app X-Frame-Options.
      resHeaders.delete('X-Frame-Options');
    } else {
      resHeaders.set('X-Content-Type-Options', 'nosniff');
      resHeaders.set('Referrer-Policy', 'strict-origin-when-cross-origin');
      resHeaders.set('Permissions-Policy', 'camera=(), geolocation=(), microphone=(self)');
      if (!resHeaders.has('X-Frame-Options')) {
        resHeaders.set('X-Frame-Options', 'DENY');
      }
      resHeaders.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    }
    logger.info({
      trace_id: traceId,
      method: c.req.method,
      path: redactBundlePreviewPath(c.req.path),
      status: c.res.status,
      duration_ms: Math.max(0, Math.round(performance.now() - start)),
    });
  });

  app.onError((err, c) => {
    const traceId = c.get('traceId') ?? `tr_${randomUUID()}`;
    try {
      // Rolled-back transactions may have persisted an out-of-band notice (e.g. disk guard)
      // in their post-rollback hook; flush those events before responding with the error.
      deps.wsHub.flushPendingEvents();
    } catch {
      // Best-effort broadcast; never mask the request error.
    }
    if (err instanceof AiloraError) {
      return c.json(err.toEnvelope(traceId), err.httpStatus as 400);
    }
    logger.error({ trace_id: traceId, err }, 'Unhandled interaction gateway error');
    const wrapped = new AiloraError('ERR_INTERNAL', 'Internal server error', {
      traceId,
    });
    return c.json(wrapped.toEnvelope(traceId), 500);
  });

  // ADR-0069 per-bundle isolated origin: match `<bundle-id>.<base-host>` before any main
  // route (including /healthz) or session auth, never read/set cookies, never expose /api.
  // Malformed or unknown sibling hosts under the bundle base also fail closed with 404.
  app.use('*', async (c, next) => {
    const baseHost = bundlePreview.primaryBaseHost;
    if (baseHost) {
      const hostHeader = c.req.header('host');
      if (isBundleHostNamespace(hostHeader, baseHost)) {
        const matchedBundleId = matchBundleHost(hostHeader, baseHost);
        if (!matchedBundleId) {
          return bundlePreview.handleUnknownBundleHost(c);
        }
        return bundlePreview.handleHostRequest(c, matchedBundleId, deps.bundleMainOrigin);
      }
    }
    await next();
  });

  // Public healthz liveness check (main origin only; registered after bundle-host isolation)
  app.get('/healthz', (c) => {
    const activeRuns = deps.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user')",
      )
      .get() as { cnt: number };
    const walRow = deps.db.prepare('PRAGMA journal_mode').get() as
      { journal_mode?: string } | undefined;
    const sandbox = deps.sandboxStatus?.();
    const disk = deps.diskHealth?.() ?? getDiskHealth(workspaceDataDir);
    const litestream = deps.litestreamStatus?.() ?? NOT_CONFIGURED_LITESTREAM;
    return c.json({
      ok: true,
      brain: 'ok',
      journal_mode: walRow?.journal_mode ?? 'unknown',
      active_runs: activeRuns.cnt,
      sandbox_ready: sandbox ? sandbox.sandbox_ready : deps.sandboxReady === true,
      // Lightweight public state only; exact percentages/lag bytes live at /api/system/health.
      disk_state: disk.state,
      litestream_configured: litestream.configured,
    });
  });

  // ADR-0097: Safe read-only Brotli/Gzip compression for `/api/*` JSON responses.
  // Explicitly excludes auth/pairing/ticket/vault/backup/email/capability-token routes
  // as defense-in-depth against compression side channels (BREACH), and marks those
  // responses `Cache-Control: no-transform` so upstream proxies/CDNs never compress them either.
  app.use('/api/*', async (c, next) => {
    await next();
    if (isCompressionExcludedApiPath(c.req.path)) {
      if (c.res.status !== 101) {
        const nextCacheControl = appendNoTransformCacheControl(c.res.headers.get('cache-control'));
        setResponseHeaderSafe(c, 'cache-control', nextCacheControl);
      }
      return;
    }
    const method = c.req.method;
    if (method !== 'GET' && method !== 'HEAD') return;
    if (c.res.status !== 200) return;
    if (c.res.headers.has('content-encoding')) return;
    if (c.res.headers.has('content-disposition')) return;
    const cacheControl = c.res.headers.get('cache-control') ?? '';
    if (hasCacheControlDirective(cacheControl, 'no-transform')) return;
    const contentType = c.res.headers.get('content-type') ?? '';
    const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (mediaType !== 'application/json') return;

    const varyValue = appendVaryHeader(c.res.headers.get('vary'), 'Accept-Encoding');
    const encoding = negotiateHttpEncoding(c.req.header('accept-encoding'));
    if (!encoding) {
      c.res.headers.set('vary', varyValue);
      return;
    }

    const declaredLengthRaw = c.res.headers.get('content-length');
    if (declaredLengthRaw !== null) {
      const declaredLength = Number(declaredLengthRaw);
      if (
        Number.isFinite(declaredLength) &&
        (declaredLength < MIN_COMPRESS_BYTES || declaredLength > MAX_COMPRESS_BYTES)
      ) {
        c.res.headers.set('vary', varyValue);
        return;
      }
    }

    if (c.res.body === null) {
      c.res.headers.set('vary', varyValue);
      return;
    }

    const raw = Buffer.from(await c.res.arrayBuffer());
    const headers = new Headers(c.res.headers);
    headers.set('vary', varyValue);
    if (raw.byteLength < MIN_COMPRESS_BYTES || raw.byteLength > MAX_COMPRESS_BYTES) {
      headers.set('content-length', String(raw.byteLength));
      c.res = new Response(method === 'HEAD' ? null : bufferToBodyView(raw), {
        status: c.res.status,
        headers,
      });
      return;
    }

    const compressed = await compressTextBuffer(raw, encoding, { brotliQuality: 4, gzipLevel: 6 });
    if (compressed.byteLength < raw.byteLength) {
      headers.set('content-encoding', encoding);
      headers.set('content-length', String(compressed.byteLength));
      headers.delete('accept-ranges');
      const etag = headers.get('etag');
      if (etag && !etag.startsWith('W/')) {
        headers.delete('etag');
      }
      c.res = new Response(method === 'HEAD' ? null : bufferToBodyView(compressed), {
        status: c.res.status,
        headers,
      });
      return;
    }

    headers.set('content-length', String(raw.byteLength));
    c.res = new Response(method === 'HEAD' ? null : bufferToBodyView(raw), {
      status: c.res.status,
      headers,
    });
  });

  // Unauthenticated session state probe (prevents noisy Day-0 401 bursts before pairing)
  registerPublicAuthRoutes(app, routeDeps);
  // ADR-0097: Single-RTT read-only Desk bootstrap (fail-closed identically to /api/auth/session)
  registerDeskBootstrapRoutes(app, routeDeps);
  // ADR-0071 public one-time runner pairing redemption (high-entropy code is the credential).
  registerPublicRunnerRoutes(app, routeDeps);
  // ADR-0100 public cryptographically-signed inbound email webhooks (Svix HMAC-SHA256).
  registerPublicEmailWebhookRoutes(app, routeDeps, drainState);

  // All remaining /api/* endpoints require valid Bearer or HttpOnly Session Cookie
  app.use('/api/*', async (c, next) => {
    const session = deps.auth.authenticateHttp({
      method: c.req.method,
      bearerToken: getBearerToken(c.req.header('authorization')),
      cookieSessionToken: readSessionCookieToken(c, deps.secureCookies),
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

  registerProtectedAuthRoutes(app, routeDeps);
  registerPushRoutes(app, routeDeps);
  registerRunnerRoutes(app, routeDeps);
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
  registerWorkspaceRoutes(app, routeDeps);
  registerBundleRoutes(app, routeDeps, bundlePreview);
  registerIdentityMemoryRoutes(app, routeDeps);
  registerSearchRoutes(app, routeDeps);

  registerThreadsRoutes(app, routeDeps);
  registerApprovalsRoutes(app, routeDeps);
  registerSettingsCharRoutes(app, routeDeps);
  registerModelsRoutes(app, routeDeps);
  registerEmailAccountRoutes(app, routeDeps);
  registerPluginRoutes(app, routeDeps);
  registerMcpRoutes(app, routeDeps);
  registerStewardRoutes(app, routeDeps);

  // ADR-0071 outbound-only runner WebSocket (bearer device token, TLS terminated at ingress).
  registerRunnerWebSocketRoutes(
    app,
    routeDeps,
    upgradeWebSocket as unknown as Parameters<typeof registerRunnerWebSocketRoutes>[2],
  );

  // ADR-0095 local voice input REST + streaming PCM WebSocket (/api/voice/*, /ws/voice).
  registerVoiceRoutes(
    app,
    routeDeps,
    upgradeWebSocket as unknown as Parameters<typeof registerVoiceRoutes>[2],
  );

  // ADR-0104 authenticated live browser screencast & interactive takeover WebSocket (/ws/browser/:id).
  registerBrowserLiveWebSocketRoutes(
    app,
    routeDeps,
    upgradeWebSocket as unknown as Parameters<typeof registerBrowserLiveWebSocketRoutes>[2],
  );

  // Pre-upgrade WebSocket authentication & cursor validation (rejects ?token= cleanly with 401/403)
  app.use('/ws', async (c, next) => {
    const reqUrl = new URL(c.req.url, 'http://localhost');
    const session = deps.auth.authenticateWsUpgrade({
      url: reqUrl,
      bearerToken: getBearerToken(c.req.header('authorization')),
      cookieSessionToken: readSessionCookieToken(c, deps.secureCookies),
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
            const msg = safeJsonParse(raw, WsClientFrameSchema);
            if (msg.type === 'ping') {
              const replyTs =
                typeof msg.ts === 'number' && Number.isInteger(msg.ts) && msg.ts > 0
                  ? msg.ts
                  : Date.now();
              ws.send(JSON.stringify({ kind: 'pong', ts: replyTs }));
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
  const MAX_BRIDGE_CONTROL_FRAME_BYTES = 64 * 1024;
  // Extension-tab PNG screenshots (captureVisibleTab) and large CJK/ARIA snapshots legitimately
  // exceed 64 KiB; enforce a strict 8 MiB ceiling specifically for authenticated `action_result` frames.
  const MAX_BRIDGE_ACTION_RESULT_BYTES = 8 * 1024 * 1024;
  const extractBridgeMessageText = (row: Record<string, unknown>): string => {
    const content =
      typeof row['content_json'] === 'string'
        ? safeJsonParse<Record<string, unknown>>(row['content_json'])
        : null;
    if (!content || typeof content !== 'object') return '';
    // Non-conversational browser session status slips belong in the live status bar, never as
    // repeated raw title bubbles inside Side Panel chat history (ADR-0109).
    if (row['role'] === 'card' && content['kind'] === 'browser_session') {
      return '';
    }
    if (typeof content['text'] === 'string' && content['text'].trim()) {
      return content['text'].trim();
    }
    const summary = typeof content['summary'] === 'string' ? content['summary'].trim() : '';
    const title = typeof content['title'] === 'string' ? content['title'].trim() : '';
    if (title && summary && summary !== title) return `${title}：${summary}`;
    return summary || title || '';
  };
  const extractBridgeMessageAttachments = (
    row: Record<string, unknown>,
  ): Array<{
    title: string;
    kind: string;
    library_item_id?: string;
    board_id?: string;
  }> => {
    const content =
      typeof row['content_json'] === 'string'
        ? safeJsonParse<Record<string, unknown>>(row['content_json'])
        : null;
    if (!content || typeof content !== 'object') return [];
    const results: Array<{
      title: string;
      kind: string;
      library_item_id?: string;
      board_id?: string;
    }> = [];
    const pushItem = (raw: unknown, fallbackKind: string) => {
      if (!raw || typeof raw !== 'object') return;
      const item = raw as Record<string, unknown>;
      const titleRaw =
        typeof item['title'] === 'string' && item['title'].trim()
          ? item['title'].trim()
          : typeof item['name'] === 'string' && item['name'].trim()
            ? item['name'].trim()
            : '';
      if (!titleRaw) return;
      const kindRaw =
        typeof item['kind'] === 'string' && item['kind'].trim()
          ? item['kind'].trim().slice(0, 64)
          : fallbackKind;
      const libraryId =
        typeof item['library_item_id'] === 'string' && item['library_item_id'].trim()
          ? item['library_item_id'].trim().slice(0, 128)
          : undefined;
      const boardId =
        typeof item['board_id'] === 'string' && item['board_id'].trim()
          ? item['board_id'].trim().slice(0, 128)
          : undefined;
      results.push({
        title: titleRaw.slice(0, 200),
        kind: kindRaw,
        ...(libraryId ? { library_item_id: libraryId } : {}),
        ...(boardId ? { board_id: boardId } : {}),
      });
    };
    const blocks = Array.isArray(content['blocks']) ? content['blocks'] : [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b['type'] === 'delivery_group' && Array.isArray(b['items'])) {
        for (const item of b['items']) {
          pushItem(item, 'deliverable');
          if (results.length >= 12) return results;
        }
      } else if (b['type'] === 'board_preview') {
        pushItem(b, 'board');
        if (results.length >= 12) return results;
      }
    }
    const attachments = Array.isArray(content['attachments']) ? content['attachments'] : [];
    for (const att of attachments) {
      pushItem(att, 'attachment');
      if (results.length >= 12) return results;
    }
    return results;
  };
  const readBridgeUiContext = (): { readonly theme?: string; readonly locale?: string } => {
    let theme: string | undefined;
    let locale: string | undefined;
    try {
      const themeRow = deps.db
        .prepare("SELECT value FROM system_meta WHERE key = 'theme_id'")
        .get() as { value?: string } | undefined;
      if (typeof themeRow?.value === 'string' && themeRow.value.trim()) {
        theme = themeRow.value.trim().slice(0, 40);
      }
    } catch {
      // Minimal test harnesses without system_meta.
    }
    try {
      const userRow = deps.db.prepare('SELECT locale FROM user_state WHERE id = 1').get() as
        { locale?: string } | undefined;
      if (typeof userRow?.locale === 'string' && userRow.locale.trim()) {
        locale = userRow.locale.trim().slice(0, 24);
      }
    } catch {
      // Minimal test harnesses without user_state.
    }
    return {
      ...(theme ? { theme } : {}),
      ...(locale ? { locale } : {}),
    };
  };
  const readPendingBridgeCheckpoints = (threadId: string) => {
    try {
      const rows = deps.db
        .prepare(
          `SELECT id, run_id, title, kind
           FROM human_checkpoints
           WHERE status = 'pending'
             AND thread_id = ?
           ORDER BY created_at DESC
           LIMIT 20`,
        )
        .all(threadId) as Array<{
        id: string;
        run_id: string;
        title: string;
        kind: string;
      }>;
      return rows.map((row) => ({
        id: row.id,
        run_id: row.run_id,
        title: row.title || row.kind || 'checkpoint',
        kind: row.kind || 'checkpoint',
      }));
    } catch {
      return [];
    }
  };
  const readThreadBridgeProgress = (
    threadId: string,
  ): { state: string; label?: string } | undefined => {
    try {
      const row = deps.db
        .prepare(
          `SELECT status, title
           FROM runs
           WHERE thread_id = ?
             AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user')
           ORDER BY updated_at DESC
           LIMIT 1`,
        )
        .get(threadId) as { status?: string; title?: string } | undefined;
      if (!row?.status) return undefined;
      const label =
        typeof row.title === 'string' && row.title.trim()
          ? row.title.trim().slice(0, 160)
          : undefined;
      return {
        state: row.status,
        ...(label ? { label } : {}),
      };
    } catch {
      return undefined;
    }
  };
  const readPendingBridgeApprovals = (threadId: string) => {
    const nowIso = new Date().toISOString();
    const rows = deps.db
      .prepare(
        `SELECT a.id, a.impact_summary, a.connector, a.use_case
         FROM approvals a
         LEFT JOIN messages m ON m.id = a.card_message_id
         LEFT JOIN runs r ON r.id = a.run_id
         WHERE a.status = 'pending'
           AND a.dismissed_at IS NULL
           AND (a.expires_at IS NULL OR a.expires_at > ?)
           AND COALESCE(m.thread_id, r.thread_id) = ?
         ORDER BY a.created_at DESC
         LIMIT 20`,
      )
      .all(nowIso, threadId) as Array<{
      id: string;
      impact_summary: string;
      connector: string;
      use_case: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      summary: row.impact_summary || `${row.connector} · ${row.use_case}`,
      kind: row.connector || 'approval',
    }));
  };
  const isAccessibleChatThread = (threadId: string): boolean => {
    const row = deps.db
      .prepare(
        `SELECT id, kind
         FROM threads
         WHERE id = ?
           AND kind IN ('main', 'branch')
           AND archived_at IS NULL`,
      )
      .get(threadId) as { id?: string; kind?: string } | undefined;
    if (!row?.id) return false;
    if (row.kind === 'branch') {
      try {
        const linkedInbound = deps.db
          .prepare('SELECT 1 FROM inbound_emails WHERE routed_thread_id = ? LIMIT 1')
          .get(threadId);
        if (linkedInbound) return false;
      } catch {
        // Minimal test harnesses without inbound_emails table.
      }
      const hasEmailMsg = deps.db
        .prepare(
          `SELECT 1 FROM messages
           WHERE thread_id = ? AND json_extract(content_json, '$.email_source') IS NOT NULL
           LIMIT 1`,
        )
        .get(threadId);
      if (hasEmailMsg) return false;
    }
    return true;
  };
  const listAccessibleChatThreads = (): Array<{
    id: string;
    title: string;
    kind: 'main' | 'branch';
    updated_at: string;
  }> => {
    try {
      let rows: Array<{
        id: string;
        title: string;
        kind: 'main' | 'branch';
        updated_at: string;
      }>;
      try {
        rows = deps.db
          .prepare(
            `SELECT t.id, t.title, t.kind, t.updated_at
             FROM threads t
             WHERE t.kind IN ('main', 'branch')
               AND t.archived_at IS NULL
               AND (
                 t.kind = 'main'
                 OR (
                   NOT EXISTS (SELECT 1 FROM inbound_emails ie WHERE ie.routed_thread_id = t.id)
                   AND NOT EXISTS (
                     SELECT 1 FROM messages m
                     WHERE m.thread_id = t.id
                       AND json_extract(m.content_json, '$.email_source') IS NOT NULL
                   )
                 )
               )
             ORDER BY CASE t.kind WHEN 'main' THEN 0 ELSE 1 END, t.pinned DESC, t.updated_at DESC
             LIMIT 30`,
          )
          .all() as Array<{
          id: string;
          title: string;
          kind: 'main' | 'branch';
          updated_at: string;
        }>;
      } catch {
        // Minimal test harnesses without inbound_emails table.
        rows = deps.db
          .prepare(
            `SELECT t.id, t.title, t.kind, t.updated_at
             FROM threads t
             WHERE t.kind IN ('main', 'branch')
               AND t.archived_at IS NULL
               AND (
                 t.kind = 'main'
                 OR NOT EXISTS (
                   SELECT 1 FROM messages m
                   WHERE m.thread_id = t.id
                     AND json_extract(m.content_json, '$.email_source') IS NOT NULL
                 )
               )
             ORDER BY CASE t.kind WHEN 'main' THEN 0 ELSE 1 END, t.pinned DESC, t.updated_at DESC
             LIMIT 30`,
          )
          .all() as Array<{
          id: string;
          title: string;
          kind: 'main' | 'branch';
          updated_at: string;
        }>;
      }
      return rows.map((row) => ({
        id: row.id,
        title: row.title || (row.kind === 'main' ? '主对话' : row.id),
        kind: row.kind,
        updated_at: row.updated_at || new Date().toISOString(),
      }));
    } catch {
      return [];
    }
  };
  const resolveEventThreadId = (event: {
    readonly entity_type?: string | undefined;
    readonly entity_id?: string | undefined;
    readonly payload?: Record<string, unknown> | undefined;
  }): string | null => {
    const payload = event.payload;
    if (typeof payload?.['thread_id'] === 'string' && payload['thread_id']) {
      return payload['thread_id'];
    }
    const messageId =
      typeof payload?.['message_id'] === 'string' && payload['message_id']
        ? payload['message_id']
        : event.entity_type === 'message' && typeof event.entity_id === 'string'
          ? event.entity_id
          : null;
    if (messageId) {
      const msgRow = deps.db
        .prepare('SELECT thread_id FROM messages WHERE id = ?')
        .get(messageId) as { thread_id?: string } | undefined;
      if (typeof msgRow?.thread_id === 'string') return msgRow.thread_id;
    }
    const approvalId =
      typeof payload?.['approval_id'] === 'string' && payload['approval_id']
        ? payload['approval_id']
        : event.entity_type === 'approval' && typeof event.entity_id === 'string'
          ? event.entity_id
          : null;
    if (approvalId) {
      const aprRow = deps.db
        .prepare(
          `SELECT COALESCE(m.thread_id, r.thread_id) AS thread_id
           FROM approvals a
           LEFT JOIN messages m ON m.id = a.card_message_id
           LEFT JOIN runs r ON r.id = a.run_id
           WHERE a.id = ?`,
        )
        .get(approvalId) as { thread_id?: string | null } | undefined;
      if (typeof aprRow?.thread_id === 'string') return aprRow.thread_id;
    }
    const checkpointId =
      typeof payload?.['checkpoint_id'] === 'string' && payload['checkpoint_id']
        ? payload['checkpoint_id']
        : event.entity_type === 'checkpoint' && typeof event.entity_id === 'string'
          ? event.entity_id
          : null;
    if (checkpointId) {
      try {
        const cpRow = deps.db
          .prepare('SELECT thread_id FROM human_checkpoints WHERE id = ?')
          .get(checkpointId) as { thread_id?: string | null } | undefined;
        if (typeof cpRow?.thread_id === 'string') return cpRow.thread_id;
      } catch {
        // Minimal test harnesses without human_checkpoints table.
      }
    }
    const runId =
      typeof payload?.['run_id'] === 'string' && payload['run_id']
        ? payload['run_id']
        : event.entity_type === 'run' && typeof event.entity_id === 'string'
          ? event.entity_id
          : null;
    if (runId) {
      try {
        const runRow = deps.db.prepare('SELECT thread_id FROM runs WHERE id = ?').get(runId) as
          { thread_id?: string | null } | undefined;
        if (typeof runRow?.thread_id === 'string') return runRow.thread_id;
      } catch {
        // Ignore missing table in minimal harnesses.
      }
    }
    return null;
  };

  const BRIDGE_HANDSHAKE_TIMEOUT_MS = 10_000;
  const BRIDGE_CHAT_RATE_WINDOW_MS = 60_000;
  const BRIDGE_CHAT_RATE_MAX = 12;
  const bridgeChatRateByToken = new Map<string, number[]>();
  const bridgeChatInFlightByKey = new Set<string>();
  const isAllowedBridgeOrigin = (originHeader: string | undefined): boolean => {
    if (!originHeader || !originHeader.trim()) return true;
    const trimmed = originHeader.trim().toLowerCase();
    return trimmed.startsWith('chrome-extension://') || trimmed.startsWith('moz-extension://');
  };

  app.get(
    '/browser-bridge',
    async (c, next) => {
      if (!isAllowedBridgeOrigin(c.req.header('origin'))) {
        return c.text('Forbidden origin', 403);
      }
      await next();
    },
    upgradeWebSocket(() => {
      let tokenId: string | null = null;
      let attachedConn: unknown = null;
      let subscribedThreadId = 'thread_main';
      let chatSink: WsSendSink | null = null;
      let detached = false;
      let unauthNonHelloFrames = 0;
      let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
      const clearHandshakeTimer = () => {
        if (handshakeTimer) {
          clearTimeout(handshakeTimer);
          handshakeTimer = null;
        }
      };
      const safeSendFrame = (
        ws: { send(data: string): void },
        frame: BrowserBridgeServerFrame,
      ): void => {
        try {
          ws.send(JSON.stringify(frame));
        } catch {
          // Socket may already be closing.
        }
      };
      const detach = () => {
        if (detached) return;
        detached = true;
        clearHandshakeTimer();
        if (chatSink) {
          deps.wsHub.removeClient(chatSink);
          chatSink = null;
        }
        if (tokenId && deps.browserSessionManager) {
          deps.browserSessionManager.bridge.detachConnection(tokenId, attachedConn ?? undefined);
          try {
            deps.wsHub.flushPendingEvents();
          } catch {
            // Ignore late socket teardown after DB shutdown.
          }
        }
      };
      return {
        onOpen(_evt, ws) {
          handshakeTimer = setTimeout(() => {
            if (!tokenId && !detached) {
              safeSendFrame(ws, {
                type: 'error',
                code: 'ERR_AUTH_UNAUTHENTICATED',
                message: 'Bridge handshake timed out',
              });
              try {
                ws.close(1008, 'Handshake timeout');
              } catch {
                // ignore
              }
            }
          }, BRIDGE_HANDSHAKE_TIMEOUT_MS);
          handshakeTimer.unref?.();
        },
        onMessage(evt, ws) {
          if (!deps.browserSessionManager) {
            safeSendFrame(ws, {
              type: 'error',
              code: 'ERR_BROWSER_BRIDGE_UNAVAILABLE',
              message: 'Browser session manager is not attached',
            });
            return;
          }
          const rawText = typeof evt.data === 'string' ? evt.data : String(evt.data);
          const byteLen = Buffer.byteLength(rawText, 'utf8');
          if (!tokenId && byteLen > MAX_BRIDGE_CONTROL_FRAME_BYTES) {
            unauthNonHelloFrames += 1;
            safeSendFrame(ws, {
              type: 'error',
              code: 'ERR_VALIDATION',
              message: 'Bridge frame exceeds maximum size',
            });
            if (unauthNonHelloFrames >= 3) {
              ws.close(1008, 'Unauthorized');
            }
            return;
          }
          if (byteLen > MAX_BRIDGE_ACTION_RESULT_BYTES) {
            if (tokenId) {
              const prefix = rawText.slice(0, 512);
              const reqMatch = /"request_id"\s*:\s*"([^"]{1,128})"/.exec(prefix);
              if (reqMatch?.[1] && /"type"\s*:\s*"action_result"/.test(prefix)) {
                deps.browserSessionManager.bridge.handleClientFrame(
                  tokenId,
                  {
                    type: 'action_result',
                    request_id: reqMatch[1],
                    ok: false,
                    error: 'Extension action_result exceeds maximum size',
                  },
                  attachedConn ?? undefined,
                );
              }
            }
            safeSendFrame(ws, {
              type: 'error',
              code: 'ERR_VALIDATION',
              message: 'Bridge frame exceeds maximum size',
            });
            return;
          }
          let raw: unknown;
          try {
            raw = JSON.parse(rawText);
          } catch {
            if (!tokenId) {
              unauthNonHelloFrames += 1;
              if (unauthNonHelloFrames >= 3) {
                ws.close(1008, 'Unauthorized');
              }
            }
            return;
          }
          if (!tokenId) {
            const hello = BrowserBridgeHelloSchema.safeParse(raw);
            if (!hello.success) {
              unauthNonHelloFrames += 1;
              safeSendFrame(ws, {
                type: 'error',
                code: 'ERR_AUTH_UNAUTHENTICATED',
                message: 'Send a hello frame with pairing token first',
              });
              if (unauthNonHelloFrames >= 3) {
                ws.close(1008, 'Unauthorized');
              }
              return;
            }
            const verified = deps.browserSessionManager.bridge.verifyToken(hello.data.token);
            if (!verified) {
              safeSendFrame(ws, {
                type: 'error',
                code: 'ERR_AUTH_UNAUTHENTICATED',
                message: 'Invalid or expired pairing token',
              });
              ws.close(1008, 'Unauthorized');
              return;
            }
            clearHandshakeTimer();
            tokenId = verified;
            attachedConn = deps.browserSessionManager.bridge.attachConnection(
              tokenId,
              (frame) => {
                safeSendFrame(ws, frame);
              },
              (reason?: string, code?: number) => {
                detach();
                ws.close(code ?? 1000, reason ?? 'Pairing token revoked');
              },
              Date.now(),
              readBridgeUiContext(),
            );
            deps.wsHub.flushPendingEvents();
            if (detached || !attachedConn) return;
            const activeTokenId = tokenId;
            const activeConnRef = attachedConn;
            chatSink = {
              readyState: 1,
              send(encoded: string) {
                if (
                  detached ||
                  !deps.browserSessionManager?.bridge.isActiveConnection(
                    activeTokenId,
                    activeConnRef,
                  )
                ) {
                  return;
                }
                const parsedFrame = safeJsonParse<WsServerFrame>(encoded);
                if (!parsedFrame || typeof parsedFrame !== 'object') return;
                const kind = parsedFrame.kind;
                if (kind === 'chat.delta' || kind === 'chat.error' || kind === 'system.notice') {
                  if (parsedFrame.thread_id !== subscribedThreadId) return;
                  safeSendFrame(ws, {
                    type: 'chat_event',
                    frame: parsedFrame as unknown as Record<string, unknown>,
                  });
                  return;
                }
                if (kind === 'progress.state') {
                  // ADR-0114 (BLOCK-1): Never forward global progress frames with raw
                  // `active_run_id` from unrelated/email/workspace runs. Only emit a
                  // sanitized, thread-scoped progress update belonging to `subscribedThreadId`.
                  const activeRunId =
                    typeof parsedFrame.active_run_id === 'string' && parsedFrame.active_run_id
                      ? parsedFrame.active_run_id
                      : null;
                  if (activeRunId) {
                    let ownerThreadId: string | null = null;
                    try {
                      const runRow = deps.db
                        .prepare('SELECT thread_id FROM runs WHERE id = ?')
                        .get(activeRunId) as { thread_id?: string | null } | undefined;
                      ownerThreadId =
                        typeof runRow?.thread_id === 'string' ? runRow.thread_id : null;
                    } catch {
                      ownerThreadId = null;
                    }
                    if (ownerThreadId !== subscribedThreadId) return;
                    safeSendFrame(ws, {
                      type: 'chat_event',
                      frame: {
                        kind: 'progress.state',
                        thread_id: subscribedThreadId,
                        state: parsedFrame.state,
                        updated_at: parsedFrame.updated_at,
                      },
                    });
                    return;
                  }
                  if (
                    parsedFrame.state === 'idle' &&
                    !readThreadBridgeProgress(subscribedThreadId)
                  ) {
                    safeSendFrame(ws, {
                      type: 'chat_event',
                      frame: {
                        kind: 'progress.state',
                        thread_id: subscribedThreadId,
                        state: 'idle',
                        updated_at: parsedFrame.updated_at,
                      },
                    });
                  }
                  return;
                }
                if (kind === 'event' && parsedFrame.event) {
                  const eventType = parsedFrame.event.event_type;
                  const payload = parsedFrame.event.payload;
                  if (eventType === 'message.created' || eventType === 'message.updated') {
                    if (payload?.['thread_id'] !== subscribedThreadId) return;
                    safeSendFrame(ws, {
                      type: 'chat_event',
                      frame: {
                        kind: 'event',
                        event: {
                          event_type: eventType,
                          entity_id: parsedFrame.event.entity_id,
                          payload: {
                            thread_id: subscribedThreadId,
                            ...(typeof payload['role'] === 'string'
                              ? { role: payload['role'] }
                              : {}),
                          },
                        },
                      },
                    });
                    return;
                  }
                  if (
                    eventType === 'card.updated' ||
                    eventType === 'approval.dismissed' ||
                    eventType === 'checkpoint.decided' ||
                    eventType === 'checkpoint.rejected' ||
                    eventType === 'run.updated'
                  ) {
                    // Fail-closed: drop events whose thread cannot be proven to match subscribedThreadId.
                    const eventThreadId = resolveEventThreadId(parsedFrame.event);
                    if (eventThreadId !== subscribedThreadId) return;
                    safeSendFrame(ws, {
                      type: 'chat_event',
                      frame: {
                        kind: 'event',
                        event: {
                          event_type: eventType,
                          payload: { thread_id: subscribedThreadId },
                        },
                      },
                    });
                    return;
                  }
                  if (eventType === 'settings.updated') {
                    safeSendFrame(ws, {
                      type: 'chat_event',
                      frame: {
                        kind: 'event',
                        event: {
                          event_type: eventType,
                          payload: {},
                        },
                      },
                    });
                    return;
                  }
                  if (eventType === 'browser.bridge.updated') {
                    const eventTokenId = payload?.['token_id'];
                    if (eventTokenId !== undefined && eventTokenId !== activeTokenId) return;
                    safeSendFrame(ws, {
                      type: 'chat_event',
                      frame: {
                        kind: 'event',
                        event: {
                          event_type: 'browser.bridge.updated',
                          payload: {
                            ...(typeof payload?.['reason'] === 'string'
                              ? { reason: payload['reason'] }
                              : {}),
                          },
                        },
                      },
                    });
                  }
                }
              },
            };
            deps.wsHub.addClient(chatSink);
            return;
          }
          if (
            !deps.browserSessionManager.bridge.isActiveConnection(
              tokenId,
              attachedConn ?? undefined,
            )
          ) {
            return;
          }
          const rawObj =
            raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
          if (rawObj?.['type'] !== 'action_result' && byteLen > MAX_BRIDGE_CONTROL_FRAME_BYTES) {
            const reqId =
              typeof rawObj?.['request_id'] === 'string' && rawObj['request_id'].trim()
                ? rawObj['request_id'].trim().slice(0, 128)
                : undefined;
            safeSendFrame(ws, {
              type: 'error',
              ...(reqId ? { request_id: reqId } : {}),
              code: 'ERR_VALIDATION',
              message: 'Bridge frame exceeds maximum size',
            });
            return;
          }
          const parsedClient = BrowserBridgeClientFrameSchema.safeParse(raw);
          if (!parsedClient.success) {
            if (typeof rawObj?.['type'] === 'string' && rawObj['type'].startsWith('chat_')) {
              const reqId =
                typeof rawObj['request_id'] === 'string' && rawObj['request_id'].trim()
                  ? rawObj['request_id'].trim().slice(0, 128)
                  : undefined;
              safeSendFrame(ws, {
                type: 'error',
                ...(reqId ? { request_id: reqId } : {}),
                code: 'ERR_VALIDATION',
                message: 'Invalid chat bridge frame',
              });
            }
            return;
          }
          const frame = parsedClient.data;
          try {
            if (frame.type === 'chat_sync') {
              const targetThreadId = frame.thread_id ?? 'thread_main';
              if (!isAccessibleChatThread(targetThreadId)) {
                safeSendFrame(ws, {
                  type: 'error',
                  code: 'ERR_NOT_FOUND',
                  message: `Thread "${targetThreadId}" not found`,
                });
                return;
              }
              subscribedThreadId = targetThreadId;
              const payload = readThreadMessagesPayload(routeDeps, targetThreadId, {
                limit: frame.limit ?? 30,
              });
              const messages = payload.items
                .map((row) => {
                  const roleRaw = row['role'];
                  const role: 'user' | 'ailora' | 'system' =
                    roleRaw === 'user' ? 'user' : roleRaw === 'ailora' ? 'ailora' : 'system';
                  const text = extractBridgeMessageText(row);
                  const attachments = extractBridgeMessageAttachments(row);
                  return {
                    id: String(row['id'] ?? ''),
                    role,
                    text,
                    created_at: String(row['created_at'] ?? new Date().toISOString()),
                    ...(attachments.length > 0 ? { attachments } : {}),
                  };
                })
                .filter(
                  (item) =>
                    item.id.length > 0 &&
                    (item.text.length > 0 || (item.attachments?.length ?? 0) > 0),
                );
              const uiContext = readBridgeUiContext();
              const progress = readThreadBridgeProgress(targetThreadId);
              safeSendFrame(ws, {
                type: 'chat_history',
                thread_id: targetThreadId,
                messages,
                pending_approvals: readPendingBridgeApprovals(targetThreadId),
                pending_checkpoints: readPendingBridgeCheckpoints(targetThreadId),
                threads: listAccessibleChatThreads(),
                ...(progress ? { progress } : {}),
                ...(uiContext.theme ? { theme: uiContext.theme } : {}),
                ...(uiContext.locale ? { locale: uiContext.locale } : {}),
              });
              if (payload.active_stream?.text) {
                safeSendFrame(ws, {
                  type: 'chat_event',
                  frame: {
                    kind: 'chat.delta',
                    stream_id: payload.active_stream.stream_id,
                    thread_id: targetThreadId,
                    chunk_seq: 0,
                    text: payload.active_stream.text,
                    done: false,
                    snapshot: true,
                  },
                });
              }
              return;
            }
            if (frame.type === 'chat_send') {
              if (drainState.draining) {
                safeSendFrame(ws, {
                  type: 'error',
                  ...(frame.request_id ? { request_id: frame.request_id } : {}),
                  code: 'ERR_CONFLICT',
                  message: 'Ailora is draining; no new work is being accepted',
                });
                return;
              }
              const targetThreadId = frame.thread_id ?? subscribedThreadId;
              const trimmedText = frame.text.trim();
              if (!trimmedText) {
                safeSendFrame(ws, {
                  type: 'error',
                  ...(frame.request_id ? { request_id: frame.request_id } : {}),
                  code: 'ERR_VALIDATION',
                  message: 'Message text is required',
                });
                return;
              }
              if (!isAccessibleChatThread(targetThreadId)) {
                safeSendFrame(ws, {
                  type: 'error',
                  ...(frame.request_id ? { request_id: frame.request_id } : {}),
                  code: 'ERR_NOT_FOUND',
                  message: `Thread "${targetThreadId}" not found`,
                });
                return;
              }
              subscribedThreadId = targetThreadId;
              if (frame.active_tab_id) {
                deps.browserSessionManager.bridge.touchActiveGrant(tokenId, frame.active_tab_id);
              }
              const activeTokenId = tokenId;
              const activeConn = attachedConn;
              const nowMs = Date.now();
              const inFlightKey = `${activeTokenId}:${targetThreadId}`;
              if (bridgeChatInFlightByKey.has(inFlightKey)) {
                safeSendFrame(ws, {
                  type: 'error',
                  ...(frame.request_id ? { request_id: frame.request_id } : {}),
                  code: 'ERR_RATE_LIMITED',
                  message: 'A chat message is already being processed on this thread',
                });
                return;
              }
              const recentHits = (bridgeChatRateByToken.get(activeTokenId) ?? []).filter(
                (ts) => nowMs - ts < BRIDGE_CHAT_RATE_WINDOW_MS,
              );
              if (bridgeChatRateByToken.size > 256) {
                for (const [key, timestamps] of bridgeChatRateByToken.entries()) {
                  const kept = timestamps.filter((ts) => nowMs - ts < BRIDGE_CHAT_RATE_WINDOW_MS);
                  if (kept.length === 0) bridgeChatRateByToken.delete(key);
                  else bridgeChatRateByToken.set(key, kept);
                }
              }
              if (recentHits.length >= BRIDGE_CHAT_RATE_MAX) {
                bridgeChatRateByToken.set(activeTokenId, recentHits);
                safeSendFrame(ws, {
                  type: 'error',
                  ...(frame.request_id ? { request_id: frame.request_id } : {}),
                  code: 'ERR_RATE_LIMITED',
                  message: 'Too many chat messages from browser extension; please wait a moment',
                });
                return;
              }
              recentHits.push(nowMs);
              bridgeChatRateByToken.set(activeTokenId, recentHits);
              try {
                appendAuditLog(deps.db, {
                  actor: `bridge:${activeTokenId}`,
                  plane: 'interaction',
                  action: 'bridge.chat_send',
                  targetRef: targetThreadId,
                  metadata: {
                    token_id: activeTokenId,
                    text_chars: trimmedText.length,
                    ...(frame.active_tab_id ? { active_tab_id: frame.active_tab_id } : {}),
                  },
                });
              } catch {
                // Best-effort audit logging.
              }
              if (deps.inboxCoordinator) {
                const nowIso = new Date().toISOString();
                const userMsgId = `msg_${randomUUID()}`;
                const traceId = `brg_${randomUUID().slice(0, 12)}`;
                try {
                  withImmediateTx(deps.db, () => {
                    const contentObj = { text: trimmedText };
                    deps.db
                      .prepare(
                        `INSERT INTO messages (
                           id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at,
                           cited_claim_ids_json
                         ) VALUES (?, ?, 'user', ?, NULL, NULL, 0, ?, '[]')`,
                      )
                      .run(userMsgId, targetThreadId, JSON.stringify(contentObj), nowIso);
                    deps.db
                      .prepare('UPDATE threads SET updated_at = ? WHERE id = ?')
                      .run(nowIso, targetThreadId);
                    appendEventLog(deps.db, {
                      eventType: 'message.created',
                      entityType: 'message',
                      entityId: userMsgId,
                      payload: {
                        message_id: userMsgId,
                        thread_id: targetThreadId,
                        role: 'user',
                        content: contentObj,
                      },
                      createdAt: nowIso,
                    });
                    deps.inboxCoordinator!.enqueue({
                      threadId: targetThreadId,
                      kind: 'user_message',
                      senderRole: 'user',
                      sourceMessageId: userMsgId,
                      priority: 0,
                      payload: {
                        text: trimmedText,
                        trace_id: traceId,
                      },
                      nowIso,
                    });
                  });
                  if (!detached) {
                    deps.browserSessionManager.bridge.sendChatAcceptedAck(
                      activeTokenId,
                      {
                        threadId: targetThreadId,
                        requestId: frame.request_id,
                        userMessageId: userMsgId,
                      },
                      activeConn ?? undefined,
                    );
                  }
                } catch (err) {
                  if (!(err instanceof AiloraError)) {
                    logger.error(
                      { err, threadId: targetThreadId },
                      'Bridge chat_send async enqueue failed',
                    );
                  }
                  if (
                    !detached &&
                    deps.browserSessionManager?.bridge.isActiveConnection(
                      activeTokenId,
                      activeConn ?? undefined,
                    )
                  ) {
                    safeSendFrame(ws, {
                      type: 'error',
                      ...(frame.request_id ? { request_id: frame.request_id } : {}),
                      code: err instanceof AiloraError ? err.code : 'ERR_INTERNAL',
                      message:
                        err instanceof AiloraError
                          ? err.message.slice(0, 500)
                          : 'Internal server error',
                    });
                  }
                }
                return;
              }
              bridgeChatInFlightByKey.add(inFlightKey);
              void deps.router
                .handleUserTurn({
                  threadId: targetThreadId,
                  text: trimmedText,
                  traceId: `brg_${randomUUID().slice(0, 12)}`,
                })
                .then(
                  (outcome) => {
                    if (
                      detached ||
                      !deps.browserSessionManager?.bridge.isActiveConnection(
                        activeTokenId,
                        activeConn ?? undefined,
                      )
                    ) {
                      return;
                    }
                    deps.browserSessionManager.bridge.sendChatAcceptedAck(
                      activeTokenId,
                      {
                        threadId: targetThreadId,
                        requestId: frame.request_id,
                        userMessageId: outcome.userMessage.id,
                      },
                      activeConn ?? undefined,
                    );
                  },
                  (err: unknown) => {
                    if (!(err instanceof AiloraError)) {
                      logger.error(
                        { err, threadId: targetThreadId },
                        'Bridge chat_send turn failed',
                      );
                    }
                    if (
                      detached ||
                      !deps.browserSessionManager?.bridge.isActiveConnection(
                        activeTokenId,
                        activeConn ?? undefined,
                      )
                    ) {
                      return;
                    }
                    safeSendFrame(ws, {
                      type: 'error',
                      ...(frame.request_id ? { request_id: frame.request_id } : {}),
                      code: err instanceof AiloraError ? err.code : 'ERR_INTERNAL',
                      message:
                        err instanceof AiloraError
                          ? err.message.slice(0, 500)
                          : 'Internal server error',
                    });
                  },
                )
                .finally(() => {
                  bridgeChatInFlightByKey.delete(inFlightKey);
                });
              return;
            }
            if (frame.type === 'chat_stop') {
              const targetThreadId = frame.thread_id ?? subscribedThreadId;
              if (!isAccessibleChatThread(targetThreadId)) {
                safeSendFrame(ws, {
                  type: 'error',
                  code: 'ERR_NOT_FOUND',
                  message: `Thread "${targetThreadId}" not found`,
                });
                return;
              }
              deps.router.stopThreadGeneration(targetThreadId);
              if (deps.inboxCoordinator) {
                void deps.inboxCoordinator
                  .stopThread(targetThreadId, { cascade: true, reason: 'user_stopped' })
                  .catch(() => undefined);
              } else if (deps.onCascadeStopThread) {
                void Promise.resolve(
                  deps.onCascadeStopThread(targetThreadId, 'user_stopped'),
                ).catch(() => undefined);
              }
              // ADR-0111 (S5): Emergency stop from Side Panel must also cancel active worker
              // runs on this thread and close active extension-tab browser sessions so background
              // workers cannot immediately re-attach chrome.debugger.
              const activeWorkerRows = deps.db
                .prepare(
                  `SELECT id FROM runs
                   WHERE thread_id = ?
                     AND status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused')`,
                )
                .all(targetThreadId) as Array<{ id: string }>;
              const activeRunIdSet = new Set(activeWorkerRows.map((r) => r.id));
              for (const tokenRunId of deps.browserSessionManager.listActiveExtensionRunIdsForToken(
                tokenId,
              )) {
                activeRunIdSet.add(tokenRunId);
              }
              const cancelledRunIds: string[] = [];
              const stopPromises: Promise<unknown>[] = [];
              for (const activeRunId of activeRunIdSet) {
                try {
                  if (deps.runControl) {
                    stopPromises.push(
                      Promise.resolve(
                        deps.runControl({
                          runId: activeRunId,
                          action: 'cancel',
                          instruction: 'Stopped from browser Side Panel',
                        }),
                      ).catch(() => undefined),
                    );
                    cancelledRunIds.push(activeRunId);
                  } else {
                    deps.runStore.transitionRun(activeRunId, 'cancelled', {
                      reason: 'Stopped from browser Side Panel',
                    });
                    deps.onRunCancelled?.(activeRunId, 'user_stopped');
                    cancelledRunIds.push(activeRunId);
                  }
                } catch {
                  // Continue stopping remaining active runs.
                }
              }
              stopPromises.push(
                deps.browserSessionManager
                  .closeExtensionSessionsForThread(targetThreadId, 'user_stopped', tokenId)
                  .catch(() => undefined),
              );
              try {
                appendAuditLog(deps.db, {
                  actor: `bridge:${tokenId}`,
                  plane: 'interaction',
                  action: 'bridge.chat_stop',
                  targetRef: targetThreadId,
                  metadata: {
                    token_id: tokenId,
                    cancelled_run_ids: cancelledRunIds,
                  },
                });
              } catch {
                // Best-effort audit logging.
              }
              deps.wsHub.flushPendingEvents();
              void Promise.allSettled(stopPromises).then(() => {
                deps.wsHub.flushPendingEvents();
              });
              safeSendFrame(ws, {
                type: 'chat_ack',
                thread_id: targetThreadId,
              });
              return;
            }
            deps.browserSessionManager.bridge.handleClientFrame(
              tokenId,
              raw,
              attachedConn ?? undefined,
            );
            deps.wsHub.flushPendingEvents();
          } catch (err) {
            if (!(err instanceof AiloraError)) {
              logger.error({ err }, 'Bridge frame handling failed');
            }
            safeSendFrame(ws, {
              type: 'error',
              code: err instanceof AiloraError ? err.code : 'ERR_INTERNAL',
              message:
                err instanceof AiloraError ? err.message.slice(0, 500) : 'Internal server error',
            });
          }
        },
        onClose: detach,
        onError: detach,
      };
    }),
  );

  // Internal loopback-only drain hook (`POST /internal/admin/drain`) — stops accepting work & flushes WAL.
  const PROXY_FORWARD_HEADERS = [
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'x-real-ip',
    'cf-connecting-ip',
    'cf-ray',
    'true-client-ip',
    'forwarded',
  ] as const;
  app.post('/internal/admin/drain', (c) => {
    const hasProxyHeader = PROXY_FORWARD_HEADERS.some((name) => Boolean(c.req.header(name)));
    const incoming = (
      c.env as
        | { readonly incoming?: { readonly socket?: { readonly remoteAddress?: string } } }
        | undefined
    )?.incoming;
    let loopback: boolean;
    if (incoming?.socket) {
      const rawAddr = incoming.socket.remoteAddress ?? '';
      const addr = rawAddr.startsWith('::ffff:') ? rawAddr.slice(7) : rawAddr;
      loopback = !hasProxyHeader && (addr === '127.0.0.1' || addr === '::1');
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
        !hasProxyHeader &&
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
    if (deps.adminDrainSecret) {
      const supplied = c.req.header('x-ailora-admin-secret') ?? '';
      const expectedBuf = Buffer.from(deps.adminDrainSecret, 'utf8');
      const suppliedBuf = Buffer.from(supplied, 'utf8');
      const secretMatches =
        expectedBuf.length === suppliedBuf.length && timingSafeEqual(expectedBuf, suppliedBuf);
      if (!secretMatches) {
        return c.json(
          new AiloraError('ERR_AUTH_FORBIDDEN', 'Valid admin drain secret is required').toEnvelope(
            `tr_${randomUUID()}`,
          ),
          403,
        );
      }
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
    ...(deps.onRunCancelled ? { onRunCancelled: deps.onRunCancelled } : {}),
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
    const rootRealDir = realpathSync.native(rootDir);
    const normalizePathForPrefix = (p: string): string =>
      process.platform === 'win32' ? p.toLowerCase() : p;
    const normalizedRootDir = normalizePathForPrefix(rootDir);
    const normalizedRootPrefix = normalizedRootDir.endsWith(sep)
      ? normalizedRootDir
      : normalizedRootDir + sep;
    const normalizedRootRealDir = normalizePathForPrefix(rootRealDir);
    const normalizedRootRealPrefix = normalizedRootRealDir.endsWith(sep)
      ? normalizedRootRealDir
      : normalizedRootRealDir + sep;
    const MAX_SINGLE_CACHED_BYTES = 4 * 1024 * 1024;
    const MAX_COMPRESSED_CACHE_BYTES = 16 * 1024 * 1024;
    const MAX_COMPRESSED_CACHE_ENTRIES = 128;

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
    const compressibleExts = new Set([
      '.html',
      '.js',
      '.mjs',
      '.css',
      '.json',
      '.webmanifest',
      '.svg',
    ]);

    // `null` acts as a negative cache sentinel for incompressible files (`compressed >= raw`)
    // so repeat requests skip zlib without consuming payload RAM.
    const compressedCache = new Map<string, Buffer | null>();
    let cachedBytesTotal = 0;
    const inFlightCompressions = new Map<string, Promise<{ body: Buffer; compressed: boolean }>>();

    const getCachedCompressed = (key: string): { hit: true; body: Buffer | null } | undefined => {
      if (!compressedCache.has(key)) return undefined;
      const hit = compressedCache.get(key) ?? null;
      compressedCache.delete(key);
      compressedCache.set(key, hit);
      return { hit: true, body: hit };
    };

    const putCachedCompressed = (key: string, buf: Buffer | null): void => {
      if (buf !== null && buf.byteLength > MAX_SINGLE_CACHED_BYTES) return;
      const prev = compressedCache.get(key);
      if (prev) {
        cachedBytesTotal -= prev.byteLength;
      }
      if (compressedCache.has(key)) {
        compressedCache.delete(key);
      }
      compressedCache.set(key, buf);
      if (buf !== null) {
        cachedBytesTotal += buf.byteLength;
      }
      while (
        compressedCache.size > MAX_COMPRESSED_CACHE_ENTRIES ||
        cachedBytesTotal > MAX_COMPRESSED_CACHE_BYTES
      ) {
        const oldestKey = compressedCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = compressedCache.get(oldestKey);
        compressedCache.delete(oldestKey);
        if (oldest) cachedBytesTotal -= oldest.byteLength;
      }
    };

    const compressStaticFile = async (
      filePath: string,
      cacheIdentity: string,
      mtimeNs: bigint,
      expectedSize: number,
      encoding: 'br' | 'gzip',
    ): Promise<{ body: Buffer; compressed: boolean }> => {
      const cacheKey = `${cacheIdentity}\0${mtimeNs}\0${expectedSize}\0${encoding}`;
      const cached = getCachedCompressed(cacheKey);
      if (cached) {
        if (cached.body !== null) {
          return { body: cached.body, compressed: true };
        }
        return { body: await readFile(filePath), compressed: false };
      }

      const existing = inFlightCompressions.get(cacheKey);
      if (existing) return existing;

      const promise = (async (): Promise<{ body: Buffer; compressed: boolean }> => {
        const raw = await readFile(filePath);
        if (raw.byteLength < MIN_COMPRESS_BYTES || raw.byteLength > MAX_COMPRESS_BYTES) {
          return { body: raw, compressed: false };
        }
        const compressed = await compressTextBuffer(raw, encoding, {
          brotliQuality: 5,
          gzipLevel: 6,
        });
        if (compressed.byteLength < raw.byteLength) {
          if (raw.byteLength === expectedSize) {
            putCachedCompressed(cacheKey, compressed);
          }
          return { body: compressed, compressed: true };
        }
        if (raw.byteLength === expectedSize) {
          putCachedCompressed(cacheKey, null);
        }
        return { body: raw, compressed: false };
      })().finally(() => {
        inFlightCompressions.delete(cacheKey);
      });

      inFlightCompressions.set(cacheKey, promise);
      return promise;
    };

    app.get('*', async (c, next) => {
      if (
        c.req.path.startsWith('/api/') ||
        c.req.path === '/ws' ||
        c.req.path.startsWith('/ws/') ||
        c.req.path === '/healthz'
      ) {
        return next();
      }
      if (c.req.path.includes('\0')) {
        return c.text('Bad Request', 400);
      }

      const rel = c.req.path.replace(/^\/+/, '');
      const candidate = resolve(rootDir, rel || 'index.html');
      const normalizedCandidate = normalizePathForPrefix(candidate);
      if (
        normalizedCandidate !== normalizedRootDir &&
        !normalizedCandidate.startsWith(normalizedRootPrefix)
      ) {
        return c.text('Forbidden', 403);
      }

      let fileToServe = candidate;
      let fileStat: BigIntStats | null = null;
      try {
        const st = await stat(fileToServe, { bigint: true });
        if (st.isFile()) fileStat = st;
      } catch {
        fileStat = null;
      }
      if (!fileStat) {
        if (extname(c.req.path)) {
          return c.text('Not Found', 404);
        }
        const spaIndex = join(rootDir, 'index.html');
        try {
          const st = await stat(spaIndex, { bigint: true });
          if (!st.isFile()) return c.text('Not Found', 404);
          fileToServe = spaIndex;
          fileStat = st;
        } catch {
          return c.text('Not Found', 404);
        }
      }

      let realFilePath: string;
      try {
        realFilePath = await realpath(fileToServe);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          return c.text('Not Found', 404);
        }
        throw err;
      }
      const normalizedRealFile = normalizePathForPrefix(realFilePath);
      if (
        normalizedRealFile !== normalizedRootRealDir &&
        !normalizedRealFile.startsWith(normalizedRootRealPrefix)
      ) {
        return c.text('Forbidden', 403);
      }

      const fileSize = Number(fileStat.size);
      const ext = extname(realFilePath).toLowerCase();
      const mime = mimeByExt[ext] ?? 'application/octet-stream';
      const isCompressible = compressibleExts.has(ext);
      const isIndexOrSw =
        normalizedRealFile.endsWith(`${sep}index.html`) ||
        normalizedRealFile.endsWith(`${sep}sw.js`) ||
        normalizedRealFile.endsWith(`${sep}ws-worker.js`) ||
        normalizedRealFile.endsWith(`${sep}voice-pcm-worklet.js`) ||
        normalizedRealFile.endsWith(`${sep}manifest.webmanifest`) ||
        normalizedRealFile.endsWith(`${sep}theme-init.js`);
      const isHtmlDoc = ext === '.html';
      const bundleConnectSources = deps.bundleOrigin
        ? [
            deps.bundleOrigin.origin,
            `${deps.bundleOrigin.protocol}//*.${deps.bundleOrigin.hostname}${
              deps.bundleOrigin.port ? `:${deps.bundleOrigin.port}` : ''
            }`,
          ].join(' ')
        : '';
      // W3C CSP3: `<iframe sandbox="allow-scripts" srcdoc="...">` micro-card previews inherit the
      // parent document's CSP intersected with their own micro-card CSP meta tag. Keeping
      // `'unsafe-inline'` in `script-src` (without `'unsafe-eval'` or external origins) allows
      // null-origin `srcdoc` micro-cards to execute their inline script while still blocking
      // external scripts, `eval`, plugins, base-URI hijacking, and framing on the host shell.
      const mainAppCsp = [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "media-src 'self' blob: data:",
        "font-src 'self' data:",
        bundleConnectSources
          ? `connect-src 'self' ws: wss: ${bundleConnectSources}`
          : "connect-src 'self' ws: wss:",
        "frame-src 'self' blob: https: http:",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join('; ');

      const headers: Record<string, string> = {
        'content-type': mime,
        'cache-control': isIndexOrSw
          ? 'no-cache, no-store, must-revalidate'
          : 'public, max-age=31536000, immutable',
        'cross-origin-resource-policy': 'same-origin',
        ...(isCompressible ? { vary: 'Accept-Encoding' } : {}),
        ...(isHtmlDoc ? { 'content-security-policy': mainAppCsp } : {}),
      };

      const encoding =
        isCompressible && fileSize >= MIN_COMPRESS_BYTES && fileSize <= MAX_COMPRESS_BYTES
          ? negotiateHttpEncoding(c.req.header('accept-encoding'))
          : null;

      let body: Buffer;
      try {
        if (encoding) {
          const cacheIdentity =
            fileStat.ino !== 0n ? `${fileStat.dev}\0${fileStat.ino}` : normalizedRealFile;
          const result = await compressStaticFile(
            realFilePath,
            cacheIdentity,
            fileStat.mtimeNs,
            fileSize,
            encoding,
          );
          body = result.body;
          if (result.compressed) {
            headers['content-encoding'] = encoding;
          }
        } else {
          body = await readFile(realFilePath);
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') {
          return c.text('Not Found', 404);
        }
        throw err;
      }

      headers['content-length'] = String(body.byteLength);
      return new Response(bufferToBodyView(body), { status: 200, headers });
    });
  }

  return { app, injectWebSocket, closeWebSockets };
}
