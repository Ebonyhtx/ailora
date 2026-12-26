import { existsSync, readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { z } from 'zod';
import { AiloraError, BrowserActionRequestSchema, BrowserProviderSchema } from '@ailora/protocol';
import { resolveSafeDataPath } from '../library-fs.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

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
          run_id: z.string().min(1).max(128),
          thread_id: z.string().min(1).max(128).optional(),
          provider: BrowserProviderSchema.default('server-headless'),
          url: z.string().url().optional(),
          allowed_domains: z.array(z.string().min(1).max(160)).max(24).optional(),
          profile_key: z.string().min(1).max(120).optional(),
          tab_id: z.string().min(1).max(128).optional(),
        })
        .strict(),
    );
    const runRow = deps.db
      .prepare('SELECT id, thread_id FROM runs WHERE id = ?')
      .get(body.run_id) as { id: string; thread_id: string } | undefined;
    if (!runRow) throw new AiloraError('ERR_NOT_FOUND', `Run "${body.run_id}" not found`);
    const session = await deps.browserSessionManager.openSession({
      runId: runRow.id,
      threadId: body.thread_id ?? runRow.thread_id,
      provider: body.provider,
      ...(body.url ? { url: body.url } : {}),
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
    deps.wsHub.flushPendingEvents();
    return c.json(result, result.hard_stop ? 429 : 200);
  });

  for (const controlAction of ['takeover', 'handback'] as const) {
    app.post(`/api/browser/sessions/:id/${controlAction}`, async (c) => {
      if (!deps.browserSessionManager) {
        throw new AiloraError(
          'ERR_BROWSER_BRIDGE_UNAVAILABLE',
          'BrowserSessionManager is not attached',
        );
      }
      const result = await deps.browserSessionManager.performAction({
        session_id: c.req.param('id'),
        action: controlAction,
        actor: 'user',
      });
      deps.wsHub.flushPendingEvents();
      return c.json(result);
    });
  }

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
    return c.json(pairing, 201);
  });

  app.get('/api/browser/bridge/status', (c) => {
    if (!deps.browserSessionManager) return c.json({ grants: [], tokens: [] });
    return c.json({
      grants: deps.browserSessionManager.bridge.listActiveGrants(),
      tokens: deps.browserSessionManager.bridge.listActiveTokens(),
    });
  });

  app.post('/api/browser/bridge/tokens/:id/revoke', (c) => {
    if (!deps.browserSessionManager) {
      throw new AiloraError('ERR_BROWSER_BRIDGE_UNAVAILABLE', 'BrowserBridge is not attached');
    }
    deps.browserSessionManager.bridge.revokeToken(c.req.param('id'), c.get('session').deviceId);
    return c.json({ ok: true });
  });
}
