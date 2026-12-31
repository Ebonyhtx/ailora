import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import { z } from 'zod';
import { AiloraError } from '@ailora/protocol';
import { PushSubscriptionStore } from '../../db/index.js';
import {
  parseJsonRequest,
  countActiveDevices,
  getBearerToken,
  readSessionCookieToken,
  sessionCookieName,
  type HonoEnv,
  type InteractionRouteDeps,
} from './shared.js';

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

export function registerPublicAuthRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  app.get('/api/auth/session', (c) => {
    const canBootstrap = countActiveDevices(deps.db) === 0;
    const bearerToken = getBearerToken(c.req.header('authorization'));
    const cookieSessionToken = readSessionCookieToken(c, deps.secureCookies);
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
        cookieSessionToken: readSessionCookieToken(c, deps.secureCookies),
        originHeader: c.req.header('origin'),
        hostHeader: c.req.header('host'),
        allowedOrigins: deps.allowedOrigins,
      });
    }
    const body = await parseJsonRequest(c, InviteCreateSchema);
    const invite = deps.auth.createPairingInvite({ ttlSeconds: body.ttl_seconds });
    const origin = deps.publicOrigin?.replace(/\/+$/, '');
    const pairFragment = `pair=${encodeURIComponent(invite.invite_id)}&secret=${encodeURIComponent(invite.one_time_secret)}`;
    return c.json(
      {
        ...invite,
        ...(origin
          ? {
              public_origin: origin,
              pair_url: `${origin}/#${pairFragment}`,
              desktop_pair_url: `ailora://pair#origin=${encodeURIComponent(origin)}&${pairFragment}`,
            }
          : {}),
      },
      201,
    );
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
      setCookie(c, sessionCookieName(deps.secureCookies), redeemed.sessionToken, {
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
}

export function registerProtectedAuthRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  app.post('/api/ws-ticket', (c) => {
    const ticket = deps.auth.mintWsTicket(c.get('session'));
    return c.json(ticket);
  });

  app.get('/api/devices', (c) => c.json({ items: deps.auth.listDevices() }));

  app.delete('/api/devices/:id', (c) => {
    const deviceId = c.req.param('id');
    const revoked = deps.auth.revokeDevice(deviceId);
    if (!revoked) {
      throw new AiloraError('ERR_NOT_FOUND', `Device "${deviceId}" not found`);
    }
    if (deps.webPush) {
      deps.webPush.removeDeviceSubscriptions(deviceId);
    } else {
      new PushSubscriptionStore(deps.db).deleteForDevice(deviceId);
    }
    deps.wsHub.flushPendingEvents();
    return c.json({ ok: true });
  });
}
