import { Hono } from 'hono';
import { AiloraError } from '@ailora/protocol';
import { loadCharacterState } from '../../steward/index.js';
import {
  countActiveDevices,
  getBearerToken,
  readSessionCookieToken,
  type HonoEnv,
  type InteractionRouteDeps,
} from './shared.js';
import { readSettingsPayload } from './settings-char-routes.js';
import { readThreadMessagesPayload, readThreadsPayload } from './threads-routes.js';
import { readRunsPayload } from './runs-routes.js';
import { readRequestsPayload } from './approvals-routes.js';
import { readAttentionCapsulePayload } from './attention-routes.js';
import { readModelConfigPayload } from './models-routes.js';
import { readBrowserSessionsPayload } from './browser-routes.js';

/**
 * ADR-0097: Unified read-only Desk bootstrap endpoint (`GET /api/desk/bootstrap`).
 *
 * Fail-closed identically to `GET /api/auth/session`: unauthenticated callers receive only
 * `{ paired: false, can_bootstrap }`. Authenticated callers receive the full critical Desk
 * snapshot in a single RTT without minting tickets or performing any state mutation.
 */
export function registerDeskBootstrapRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  app.get('/api/desk/bootstrap', (c) => {
    c.header('cache-control', 'no-store, private');
    const canBootstrap = countActiveDevices(deps.db) === 0;
    const bearerToken = getBearerToken(c.req.header('authorization'));
    const cookieSessionToken = readSessionCookieToken(c, deps.secureCookies);
    if (!bearerToken && !cookieSessionToken) {
      return c.json({ paired: false, can_bootstrap: canBootstrap });
    }

    let session;
    try {
      session = deps.auth.authenticateHttp({
        method: 'GET',
        bearerToken,
        cookieSessionToken,
        originHeader: c.req.header('origin'),
        hostHeader: c.req.header('host'),
        allowedOrigins: deps.allowedOrigins,
      });
    } catch {
      return c.json({ paired: false, can_bootstrap: canBootstrap });
    }

    const requestedThreadId = c.req.query('thread_id')?.trim();
    const threads = readThreadsPayload(deps, { includeArchived: true, includeWorkspace: false });
    const threadItems = threads.items;
    const requestedValid =
      requestedThreadId &&
      threadItems.some((row) => typeof row['id'] === 'string' && row['id'] === requestedThreadId);
    const activeThreadId = requestedValid
      ? requestedThreadId
      : ((threadItems.find((row) => row['kind'] === 'main')?.['id'] as string | undefined) ??
        (threadItems[0]?.['id'] as string | undefined) ??
        'thread_main');

    const hasActiveThread = threadItems.some((row) => row['id'] === activeThreadId);
    const messages = hasActiveThread
      ? readThreadMessagesPayload(deps, activeThreadId, { limit: 60 })
      : { items: [], next_cursor: null, active_stream: null };

    let modelConfig: ReturnType<typeof readModelConfigPayload> | null = null;
    let modelConfigError: string | null = null;
    try {
      modelConfig = readModelConfigPayload(deps);
    } catch (err) {
      if (err instanceof AiloraError && err.code === 'ERR_MODEL_CONFIG_CORRUPT') {
        modelConfig = null;
        modelConfigError = err.code;
      } else {
        throw err;
      }
    }

    return c.json({
      paired: true,
      can_bootstrap: false,
      device_id: session.deviceId,
      platform: session.platform,
      settings: readSettingsPayload(deps),
      character: loadCharacterState(deps.db),
      threads,
      active_thread_id: activeThreadId,
      messages,
      runs: readRunsPayload(deps),
      requests: readRequestsPayload(deps),
      attention_capsule: readAttentionCapsulePayload(deps),
      model_config: modelConfig,
      model_config_error: modelConfigError,
      browser_sessions: readBrowserSessionsPayload(deps, false),
      sync_next_seq: deps.wsHub.getLatestSeq(),
    });
  });
}
