import { existsSync, readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  AiloraError,
  BrowserActionRequestSchema,
  BrowserLiveClientFrameSchema,
  BrowserProviderSchema,
  encodeBrowserLiveBinaryFrame,
} from '@ailora/protocol';
import { buildBrowserExtensionZip } from '../../config/extension-bundle.js';
import { withImmediateTx } from '../../db/index.js';
import { enqueueSteer } from '../../orchestrator/index.js';
import { resolveSafeDataPath } from '../library-fs.js';
import {
  getBearerToken,
  parseJsonRequest,
  readSessionCookieToken,
  type HonoEnv,
  type InteractionRouteDeps,
} from './shared.js';

interface BrowserLiveWsLike {
  send(data: string | Uint8Array, options?: { readonly compress?: boolean }): void;
  close(code?: number, reason?: string): void;
  readonly readyState?: number;
  readonly raw?: { readonly bufferedAmount?: number } | undefined;
}

interface OutboundLiveFrame {
  readonly data: Buffer;
  readonly mimeType: string;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly timestamp: number;
}

type UpgradeBrowserLiveWsFn = (
  createEvents: (c: {
    get(key: 'session'): { readonly deviceId: string };
    req: { param(name: string): string; header(name: string): string | undefined };
  }) => {
    onOpen?: (evt: unknown, ws: BrowserLiveWsLike) => void;
    onMessage?: (evt: { data: unknown }, ws: BrowserLiveWsLike) => void;
    onClose?: (evt: unknown, ws: BrowserLiveWsLike) => void;
    onError?: (evt: unknown, ws: BrowserLiveWsLike) => void;
  },
) => unknown;

function normalizeUserBrowserUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new AiloraError('ERR_VALIDATION', `Invalid browser URL "${trimmed}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AiloraError('ERR_VALIDATION', 'Only http:// and https:// URLs are supported');
  }
  return parsed.toString();
}

function safeOriginLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // ignore malformed URL
  }
  return '';
}

function resumeRunAfterBrowserHandback(
  deps: InteractionRouteDeps,
  session: { readonly id: string; readonly run_id: string | null; readonly url: string },
): boolean {
  if (!session.run_id) return false;
  const resumed = withImmediateTx(deps.db, () => {
    let run;
    try {
      run = deps.runStore.requireRun(session.run_id!);
    } catch {
      return false;
    }
    if (run.status !== 'awaiting_user') return false;
    const latest = deps.runStore.getLatestCheckpoint<Record<string, unknown>>(run.id);
    const state = latest?.state;
    const waitingOnTakeover = Boolean(
      state &&
      typeof state === 'object' &&
      state['awaiting'] === 'browser_takeover' &&
      (!state['browser_session_id'] || state['browser_session_id'] === session.id),
    );
    if (!waitingOnTakeover) return false;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const safeOrigin = safeOriginLabel(session.url);
    deps.runStore.transitionRun(run.id, 'running', {
      reason: 'browser_takeover_handback',
      leaseOwner: 'resume_pending',
      leaseExpiresAt: new Date(nowMs + 120_000).toISOString(),
      nextStep: 'resume_worker',
      checkpointState: {
        browser_handback: {
          session_id: session.id,
          ...(safeOrigin ? { origin: safeOrigin } : {}),
          handed_back_at: nowIso,
        },
      },
      nowIso,
    });
    enqueueSteer(deps.db, {
      runId: run.id,
      threadId: run.thread_id,
      instruction: `用户已完成浏览器接管操作并归还控制权（会话 ${session.id}${safeOrigin ? `，站点：${safeOrigin}` : ''}）。请调用 browser(action="snapshot", session_id="${session.id}") 检查最新页面状态并继续原任务。`,
      via: 'browser_takeover_handback',
      nowIso,
    });
    return true;
  });
  if (resumed) {
    deps.onRunResumed?.();
  }
  return resumed;
}

function failWaitingRunAfterBrowserStop(
  deps: InteractionRouteDeps,
  session: { readonly id: string; readonly run_id: string | null },
): void {
  if (!session.run_id) return;
  const cancelled = withImmediateTx(deps.db, () => {
    let run;
    try {
      run = deps.runStore.requireRun(session.run_id!);
    } catch {
      return false;
    }
    if (run.status !== 'awaiting_user') return false;
    const latest = deps.runStore.getLatestCheckpoint<Record<string, unknown>>(run.id);
    const state = latest?.state;
    const waitingOnTakeover = Boolean(
      state &&
      typeof state === 'object' &&
      state['awaiting'] === 'browser_takeover' &&
      (!state['browser_session_id'] || state['browser_session_id'] === session.id),
    );
    if (!waitingOnTakeover) return false;
    deps.runStore.transitionRun(run.id, 'cancelled', {
      reason: 'user_stopped_browser',
      acceptanceStatus: 'not_applicable',
    });
    return true;
  });
  if (cancelled) {
    deps.onRunCancelled?.(session.run_id, 'user_stopped_browser');
  }
}

export function readBrowserSessionsPayload(deps: InteractionRouteDeps, activeOnly = false) {
  if (!deps.browserSessionManager) return { items: [] };
  return { items: deps.browserSessionManager.listSessions(activeOnly) };
}

export function registerBrowserRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  const workspaceDataDir = deps.workspaceDataDir;
  app.get('/api/browser/sessions', (c) => {
    const activeRaw = c.req.query('active');
    const activeOnly = activeRaw === '1' || activeRaw === 'true';
    return c.json(readBrowserSessionsPayload(deps, activeOnly));
  });

  app.post('/api/browser/sessions', async (c) => {
    if (!deps.browserSessionManager) {
      throw new AiloraError(
        'ERR_BROWSER_BRIDGE_UNAVAILABLE',
        'BrowserSessionManager is not attached',
      );
    }
    const body = await parseJsonRequest(
      c,
      z
        .object({
          run_id: z.string().min(1).max(128).optional(),
          thread_id: z.string().min(1).max(128).optional(),
          provider: BrowserProviderSchema.default('server-headless'),
          url: z.string().min(1).max(2048).optional(),
          allowed_domains: z.array(z.string().min(1).max(160)).max(24).optional(),
          profile_key: z.string().min(1).max(120).optional(),
          tab_id: z.string().min(1).max(128).optional(),
        })
        .strict(),
    );
    let runId: string | undefined;
    let threadId = body.thread_id;
    if (body.run_id) {
      const runRow = deps.db
        .prepare('SELECT id, thread_id FROM runs WHERE id = ?')
        .get(body.run_id) as { id: string; thread_id: string } | undefined;
      if (!runRow) throw new AiloraError('ERR_NOT_FOUND', `Run "${body.run_id}" not found`);
      runId = runRow.id;
      threadId = body.thread_id ?? runRow.thread_id;
    }
    const normalizedUrl = normalizeUserBrowserUrl(body.url);
    const session = await deps.browserSessionManager.openSession({
      ...(runId ? { runId } : {}),
      ...(threadId ? { threadId } : {}),
      provider: body.provider,
      ...(normalizedUrl ? { url: normalizedUrl } : {}),
      ...(body.allowed_domains ? { allowedDomains: body.allowed_domains } : {}),
      ...(body.profile_key ? { profileKey: body.profile_key } : {}),
      ...(body.tab_id ? { tabId: body.tab_id } : {}),
      actor: 'user',
    });
    deps.wsHub.flushPendingEvents();
    return c.json({ session }, 201);
  });

  app.get('/api/browser/sessions/:id', (c) => {
    if (!deps.browserSessionManager)
      throw new AiloraError('ERR_NOT_FOUND', 'Browser session not found');
    const session = deps.browserSessionManager.getSession(c.req.param('id'));
    if (!session) throw new AiloraError('ERR_NOT_FOUND', 'Browser session not found');
    return c.json({
      session,
      events: deps.browserSessionManager.listEvents(session.id),
    });
  });

  app.get('/api/browser/sessions/:id/events', (c) => {
    if (!deps.browserSessionManager)
      throw new AiloraError('ERR_NOT_FOUND', 'Browser session not found');
    const limitRaw = Number.parseInt(c.req.query('limit') ?? '100', 10);
    return c.json({
      items: deps.browserSessionManager.listEvents(
        c.req.param('id'),
        Number.isFinite(limitRaw) ? limitRaw : 100,
      ),
    });
  });

  app.post('/api/browser/sessions/:id/actions', async (c) => {
    if (!deps.browserSessionManager) {
      throw new AiloraError(
        'ERR_BROWSER_BRIDGE_UNAVAILABLE',
        'BrowserSessionManager is not attached',
      );
    }
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = BrowserActionRequestSchema.parse({
      ...rawBody,
      session_id: c.req.param('id'),
    });
    const result = await deps.browserSessionManager.performAction({ ...parsed, actor: 'user' });
    let resumedRun = false;
    if (parsed.action === 'handback' && result.ok) {
      resumedRun = resumeRunAfterBrowserHandback(deps, result.session);
    } else if (parsed.action === 'close' && result.ok) {
      failWaitingRunAfterBrowserStop(deps, result.session);
    }
    deps.wsHub.flushPendingEvents();
    return c.json(
      { ...result, ...(resumedRun ? { resumed_run: true } : {}) },
      result.hard_stop ? 429 : 200,
    );
  });

  for (const controlAction of ['takeover', 'handback'] as const) {
    app.post(`/api/browser/sessions/:id/${controlAction}`, async (c) => {
      if (!deps.browserSessionManager) {
        throw new AiloraError(
          'ERR_BROWSER_BRIDGE_UNAVAILABLE',
          'BrowserSessionManager is not attached',
        );
      }
      const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const rememberLogin =
        controlAction === 'handback' && rawBody['remember_login'] === true ? true : undefined;
      const result = await deps.browserSessionManager.performAction({
        session_id: c.req.param('id'),
        action: controlAction,
        ...(rememberLogin ? { remember_login: true } : {}),
        actor: 'user',
      });
      let resumedRun = false;
      if (controlAction === 'handback' && result.ok) {
        resumedRun = resumeRunAfterBrowserHandback(deps, result.session);
      }
      deps.wsHub.flushPendingEvents();
      return c.json({ ...result, ...(resumedRun ? { resumed_run: true } : {}) });
    });
  }

  app.post('/api/browser/sessions/:id/save-login', async (c) => {
    if (!deps.browserSessionManager) {
      throw new AiloraError(
        'ERR_BROWSER_BRIDGE_UNAVAILABLE',
        'BrowserSessionManager is not attached',
      );
    }
    const item = await deps.browserSessionManager.saveSiteLoginState(c.req.param('id'), 'user');
    deps.wsHub.flushPendingEvents();
    return c.json({ item }, 201);
  });

  app.get('/api/browser/site-states', (c) => {
    if (!deps.browserSessionManager) return c.json({ items: [] });
    return c.json({ items: deps.browserSessionManager.listSiteStates() });
  });

  app.delete('/api/browser/site-states/:id', (c) => {
    if (!deps.browserSessionManager) {
      throw new AiloraError(
        'ERR_BROWSER_BRIDGE_UNAVAILABLE',
        'BrowserSessionManager is not attached',
      );
    }
    const removed = deps.browserSessionManager.deleteSiteState(
      c.req.param('id'),
      c.get('session').deviceId,
    );
    if (!removed) throw new AiloraError('ERR_NOT_FOUND', 'Saved site login state not found');
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true });
  });

  app.post('/api/browser/sessions/:id/stop', async (c) => {
    if (!deps.browserSessionManager) {
      throw new AiloraError(
        'ERR_BROWSER_BRIDGE_UNAVAILABLE',
        'BrowserSessionManager is not attached',
      );
    }
    const session = await deps.browserSessionManager.closeSession(
      c.req.param('id'),
      'user_stopped',
      'user',
    );
    failWaitingRunAfterBrowserStop(deps, session);
    deps.wsHub.flushPendingEvents();
    return c.json({ session });
  });

  app.get('/api/browser/sessions/:id/screenshot', (c) => {
    if (!deps.browserSessionManager) throw new AiloraError('ERR_NOT_FOUND', 'Screenshot not found');
    const session = deps.browserSessionManager.getSession(c.req.param('id'));
    if (!session?.last_screenshot_path) {
      throw new AiloraError('ERR_NOT_FOUND', 'Screenshot not found');
    }
    const { absPath } = resolveSafeDataPath(workspaceDataDir, session.last_screenshot_path);
    if (!existsSync(absPath)) {
      throw new AiloraError('ERR_NOT_FOUND', 'Screenshot not found');
    }
    return new Response(new Uint8Array(readFileSync(absPath)), {
      status: 200,
      headers: {
        'content-type': 'image/png',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  });

  app.post('/api/browser/bridge/pair', async (c) => {
    if (!deps.browserSessionManager) {
      throw new AiloraError('ERR_BROWSER_BRIDGE_UNAVAILABLE', 'BrowserBridge is not attached');
    }
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const label = typeof rawBody['label'] === 'string' ? rawBody['label'] : 'Browser Extension';
    const session = c.get('session');
    const pairing = deps.browserSessionManager.bridge.createPairingToken(label, session.deviceId);
    deps.wsHub.flushPendingEvents();
    return c.json(pairing, 201);
  });

  app.get('/api/browser/bridge/status', (c) => {
    if (!deps.browserSessionManager) return c.json({ grants: [], tokens: [] });
    return c.json({
      grants: deps.browserSessionManager.bridge.listConnectedGrants(),
      tokens: deps.browserSessionManager.bridge.listActiveTokens(),
    });
  });

  app.post('/api/browser/bridge/tokens/:id/revoke', (c) => {
    if (!deps.browserSessionManager) {
      throw new AiloraError('ERR_BROWSER_BRIDGE_UNAVAILABLE', 'BrowserBridge is not attached');
    }
    deps.browserSessionManager.bridge.revokeToken(c.req.param('id'), c.get('session').deviceId);
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true });
  });

  app.get('/api/browser/bridge/extension.zip', () => {
    const zipBytes = buildBrowserExtensionZip(undefined, {
      appOrigin: deps.publicOrigin ?? deps.bundleMainOrigin,
    });
    return new Response(new Uint8Array(zipBytes), {
      status: 200,
      headers: {
        'content-type': 'application/zip',
        'content-disposition': 'attachment; filename="ailora-chrome-extension.zip"',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  });
}

/**
 * Authenticated live-view WebSocket (`/ws/browser/:id`, ADR-0104 / ADR-0106).
 * Reuses the exact same session-cookie + Origin pre-upgrade authentication as `/ws`,
 * streams reference-counted binary `ALBF` JPEG screencast frames with per-client `frame_ack` +
 * `bufferedAmount` latest-frame-wins backpressure (0 FPS when unwatched), pushes live navigation
 * state updates, and forwards interactive mouse/wheel/keyboard/IME/resize input ONLY while
 * `state === 'user_takeover'`.
 */
export function registerBrowserLiveWebSocketRoutes(
  app: Hono<HonoEnv>,
  deps: InteractionRouteDeps,
  upgradeWebSocket: UpgradeBrowserLiveWsFn,
): void {
  app.use('/ws/browser/:id', async (c, next) => {
    const reqUrl = new URL(c.req.url, 'http://localhost');
    const session = deps.auth.authenticateWsUpgrade({
      url: reqUrl,
      bearerToken: getBearerToken(c.req.header('authorization')),
      cookieSessionToken: readSessionCookieToken(c, deps.secureCookies),
      originHeader: c.req.header('origin'),
      hostHeader: c.req.header('host'),
      allowedOrigins: deps.allowedOrigins,
    });
    if (!deps.browserSessionManager) {
      throw new AiloraError(
        'ERR_BROWSER_BRIDGE_UNAVAILABLE',
        'BrowserSessionManager is not attached',
      );
    }
    const browserSession = deps.browserSessionManager.getSession(c.req.param('id'));
    if (!browserSession) {
      throw new AiloraError('ERR_NOT_FOUND', 'Browser session not found');
    }
    c.set('session', session);
    await next();
  });

  app.get(
    '/ws/browser/:id',
    upgradeWebSocket((c) => {
      const sessionId = c.req.param('id');
      let unsubscribe: (() => void) | null = null;
      let unsubscribeState: (() => void) | null = null;
      let closed = false;
      const MAX_CLIENT_FRAME_BYTES = 16_384;
      const MAX_QUEUED_INPUTS = 64;
      const MAX_INPUTS_PER_SEC = 180;
      const MAX_WS_BUFFERED_BYTES = 131_072;
      const ACK_FALLBACK_TIMEOUT_MS = 1_200;
      const BUFFER_RETRY_DELAY_MS = 60;
      const inputQueue: Array<ReturnType<typeof BrowserLiveClientFrameSchema.parse>> = [];
      let drainingQueue = false;
      let rateWindowStart = Date.now();
      let rateWindowCount = 0;

      // Per-socket ack-paced binary frame flow control (ADR-0106).
      let nextFrameSeq = 0;
      let unackedSeq: number | null = null;
      let pendingFrame: OutboundLiveFrame | null = null;
      let frameFlowTimer: ReturnType<typeof setTimeout> | null = null;

      const clearFrameFlowTimer = (): void => {
        if (frameFlowTimer !== null) {
          clearTimeout(frameFlowTimer);
          frameFlowTimer = null;
        }
      };

      const isWsWritable = (ws: BrowserLiveWsLike): boolean =>
        !closed && (ws.readyState === undefined || ws.readyState === 1);

      const isBufferClear = (ws: BrowserLiveWsLike): boolean =>
        (ws.raw?.bufferedAmount ?? 0) < MAX_WS_BUFFERED_BYTES;

      const scheduleFlowFlush = (ws: BrowserLiveWsLike, delayMs: number): void => {
        clearFrameFlowTimer();
        if (closed) return;
        frameFlowTimer = setTimeout(() => {
          frameFlowTimer = null;
          if (!isWsWritable(ws)) return;
          if (!isBufferClear(ws)) {
            if (pendingFrame !== null || unackedSeq !== null) {
              scheduleFlowFlush(ws, BUFFER_RETRY_DELAY_MS);
            }
            return;
          }
          // Self-heal if client missed/omitted a frame_ack before timeout.
          unackedSeq = null;
          const next = pendingFrame;
          pendingFrame = null;
          if (next) {
            sendBinaryFrame(ws, next);
          }
        }, delayMs);
        frameFlowTimer.unref?.();
      };

      const sendBinaryFrame = (ws: BrowserLiveWsLike, frame: OutboundLiveFrame): void => {
        if (!isWsWritable(ws) || frame.data.byteLength === 0) return;
        nextFrameSeq = (nextFrameSeq + 1) >>> 0;
        if (nextFrameSeq === 0) nextFrameSeq = 1;
        const seq = nextFrameSeq;
        const packet = encodeBrowserLiveBinaryFrame({
          data: frame.data,
          mimeType: frame.mimeType === 'image/png' ? 'image/png' : 'image/jpeg',
          viewportWidth: frame.viewportWidth,
          viewportHeight: frame.viewportHeight,
          seq,
        });
        try {
          ws.send(packet, { compress: false });
          unackedSeq = seq;
          scheduleFlowFlush(ws, ACK_FALLBACK_TIMEOUT_MS);
        } catch {
          unackedSeq = null;
        }
      };

      const enqueueOutboundFrame = (ws: BrowserLiveWsLike, frame: OutboundLiveFrame): void => {
        if (!isWsWritable(ws) || frame.data.byteLength === 0) return;
        if (unackedSeq === null && isBufferClear(ws)) {
          sendBinaryFrame(ws, frame);
          return;
        }
        // Latest-frame-wins: drop stale intermediate frames instead of growing TCP queues.
        pendingFrame = frame;
        if (unackedSeq === null && frameFlowTimer === null) {
          scheduleFlowFlush(ws, BUFFER_RETRY_DELAY_MS);
        }
      };

      const drainInputQueue = async (ws: BrowserLiveWsLike): Promise<void> => {
        if (drainingQueue) return;
        drainingQueue = true;
        try {
          while (!closed && inputQueue.length > 0) {
            const frame = inputQueue.shift()!;
            const manager = deps.browserSessionManager;
            if (!manager) break;
            try {
              const { stateChanged } = await manager.handleLiveClientFrame(sessionId, frame);
              if (stateChanged) {
                deps.wsHub.flushPendingEvents();
                await pushState(ws);
              }
            } catch (err) {
              safeSend(ws, {
                type: 'error',
                code: err instanceof AiloraError ? err.code : 'ERR_BROWSER_INPUT_FAILED',
                message: err instanceof Error ? err.message : 'Browser input failed',
              });
            }
          }
        } finally {
          drainingQueue = false;
          if (closed) {
            void deps.browserSessionManager
              ?.releaseHeldLiveInputs(sessionId)
              .catch(() => undefined);
          }
        }
      };

      const safeSend = (ws: BrowserLiveWsLike, payload: Record<string, unknown>): void => {
        if (!isWsWritable(ws)) return;
        try {
          ws.send(JSON.stringify(payload));
        } catch {
          // Ignore closed socket races.
        }
      };

      const pushState = async (ws: BrowserLiveWsLike): Promise<void> => {
        if (!deps.browserSessionManager || closed) return;
        try {
          const liveState = await deps.browserSessionManager.getLiveState(sessionId);
          safeSend(ws, { type: 'state', ...liveState });
        } catch {
          // Ignore if session closed mid-flight.
        }
      };

      const teardown = (): void => {
        if (closed) return;
        closed = true;
        inputQueue.length = 0;
        pendingFrame = null;
        unackedSeq = null;
        clearFrameFlowTimer();
        if (unsubscribeState) {
          unsubscribeState();
          unsubscribeState = null;
        }
        if (unsubscribe) {
          unsubscribe();
          unsubscribe = null;
        }
        void deps.browserSessionManager?.releaseHeldLiveInputs(sessionId).catch(() => undefined);
      };

      return {
        onOpen(_evt, ws) {
          const manager = deps.browserSessionManager;
          if (!manager) {
            safeSend(ws, {
              type: 'error',
              code: 'ERR_BROWSER_BRIDGE_UNAVAILABLE',
              message: 'Browser session manager is not attached',
            });
            ws.close(1011, 'Unavailable');
            return;
          }
          unsubscribeState = manager.subscribeLiveState(sessionId, () => {
            if (closed) return;
            deps.wsHub.flushPendingEvents();
            void pushState(ws);
          });
          void (async () => {
            await pushState(ws);
            if (closed) return;
            try {
              const unsub = await manager.subscribeLiveFrames(sessionId, (frame) => {
                enqueueOutboundFrame(ws, frame);
              });
              if (closed) {
                unsub();
              } else {
                unsubscribe = unsub;
              }
            } catch (err) {
              safeSend(ws, {
                type: 'error',
                code: err instanceof AiloraError ? err.code : 'ERR_BROWSER_LIVE_UNAVAILABLE',
                message: err instanceof Error ? err.message : 'Unable to start live view',
              });
            }
          })();
        },
        onMessage(evt, ws) {
          const manager = deps.browserSessionManager;
          if (!manager || closed) return;
          const rawStr = typeof evt.data === 'string' ? evt.data : String(evt.data);
          if (Buffer.byteLength(rawStr, 'utf8') > MAX_CLIENT_FRAME_BYTES) {
            safeSend(ws, {
              type: 'error',
              code: 'ERR_VALIDATION',
              message: 'Browser live control frame exceeds 16 KiB limit',
            });
            return;
          }
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(rawStr);
          } catch {
            return;
          }
          const parsed = BrowserLiveClientFrameSchema.safeParse(parsedJson);
          if (!parsed.success) {
            safeSend(ws, {
              type: 'error',
              code: 'ERR_VALIDATION',
              message: 'Invalid browser live control frame',
            });
            return;
          }
          if (parsed.data.type === 'ping') {
            safeSend(ws, { type: 'pong', ts: Date.now() });
            return;
          }
          if (parsed.data.type === 'frame_ack') {
            if (unackedSeq !== null && parsed.data.seq === unackedSeq) {
              unackedSeq = null;
              clearFrameFlowTimer();
              if (pendingFrame !== null) {
                if (isBufferClear(ws)) {
                  const next = pendingFrame;
                  pendingFrame = null;
                  sendBinaryFrame(ws, next);
                } else {
                  scheduleFlowFlush(ws, BUFFER_RETRY_DELAY_MS);
                }
              }
            }
            return;
          }

          const frame = parsed.data;
          const isPointerMove = frame.type === 'mouse' && frame.event === 'move';
          const isReleaseEvent =
            (frame.type === 'mouse' && frame.event === 'up') ||
            (frame.type === 'key' && frame.event === 'up');

          // Coalesce consecutive moves, wheels, pending resizes, and duplicate trailing releases
          // BEFORE rate/capacity rejection so already-accepted frames are never lost.
          if (isPointerMove) {
            const tail = inputQueue[inputQueue.length - 1];
            if (tail && tail.type === 'mouse' && tail.event === 'move') {
              inputQueue[inputQueue.length - 1] = frame;
              return;
            }
          } else if (frame.type === 'wheel') {
            const tail = inputQueue[inputQueue.length - 1];
            if (tail && tail.type === 'wheel' && (tail.modifiers ?? 0) === (frame.modifiers ?? 0)) {
              inputQueue[inputQueue.length - 1] = {
                type: 'wheel',
                x: frame.x,
                y: frame.y,
                delta_x: Math.max(-5000, Math.min(5000, tail.delta_x + frame.delta_x)),
                delta_y: Math.max(-5000, Math.min(5000, tail.delta_y + frame.delta_y)),
                ...(frame.modifiers !== undefined ? { modifiers: frame.modifiers } : {}),
              };
              return;
            }
          } else if (frame.type === 'resize') {
            const existingResizeIdx = inputQueue.findIndex((item) => item.type === 'resize');
            if (existingResizeIdx >= 0) {
              inputQueue[existingResizeIdx] = frame;
              return;
            }
          } else if (isReleaseEvent) {
            for (let i = inputQueue.length - 1; i >= 0; i -= 1) {
              const item = inputQueue[i]!;
              if (frame.type === 'mouse' && item.type === 'mouse') {
                const sameBtn = (item.button ?? 'left') === (frame.button ?? 'left');
                if (sameBtn && item.event === 'down') break;
                if (sameBtn && item.event === 'up') {
                  inputQueue[i] = frame;
                  return;
                }
              } else if (frame.type === 'key' && item.type === 'key' && item.key === frame.key) {
                if (item.event === 'down') break;
                if (item.event === 'up') {
                  inputQueue[i] = frame;
                  return;
                }
              }
            }
          }

          const nowMs = Date.now();
          if (nowMs - rateWindowStart >= 1000) {
            rateWindowStart = nowMs;
            rateWindowCount = 0;
          }
          if (!isPointerMove && !isReleaseEvent) {
            rateWindowCount += 1;
            if (rateWindowCount > MAX_INPUTS_PER_SEC) {
              safeSend(ws, {
                type: 'error',
                code: 'ERR_RATE_LIMITED',
                message: 'Too many browser input events; slow down slightly',
              });
              return;
            }
          }

          if (inputQueue.length >= MAX_QUEUED_INPUTS) {
            if (isPointerMove) return;
            // Evict stale pointer move (or wheel/oldest entry for release events) while keeping
            // inputQueue strictly bounded at MAX_QUEUED_INPUTS.
            let evictIdx = inputQueue.findIndex(
              (item) => item.type === 'mouse' && item.event === 'move',
            );
            if (evictIdx === -1 && isReleaseEvent) {
              evictIdx = inputQueue.findIndex((item) => item.type === 'wheel');
            }
            if (evictIdx === -1 && isReleaseEvent) {
              evictIdx = inputQueue.findIndex(
                (item) =>
                  !(item.type === 'mouse' && item.event === 'up') &&
                  !(item.type === 'key' && item.event === 'up'),
              );
            }
            if (evictIdx >= 0) {
              inputQueue.splice(evictIdx, 1);
            } else if (isReleaseEvent) {
              inputQueue.shift();
            } else {
              safeSend(ws, {
                type: 'error',
                code: 'ERR_RATE_LIMITED',
                message: 'Browser input queue is busy; retry in a moment',
              });
              return;
            }
          }
          inputQueue.push(frame);
          void drainInputQueue(ws);
        },
        onClose: teardown,
        onError: teardown,
      };
    }) as never,
  );
}
