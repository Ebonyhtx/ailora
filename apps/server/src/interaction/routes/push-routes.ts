import { Hono } from 'hono';
import { z } from 'zod';
import { AiloraError, safeJsonParse } from '@ailora/protocol';
import { PushSubscriptionStore } from '../../db/index.js';
import { parseJsonRequest, type HonoEnv, type InteractionRouteDeps } from './shared.js';

export interface WebPushServicePort {
  getStatus(
    deviceId: string,
    endpoint?: string | undefined,
  ): {
    readonly supported: boolean;
    readonly public_key: string | null;
    readonly subscribed: boolean;
    readonly subscription_count: number;
  };
  subscribe(input: {
    readonly deviceId: string;
    readonly endpoint: string;
    readonly keys: {
      readonly p256dh: string;
      readonly auth: string;
    };
    readonly userAgent?: string | undefined;
  }): Promise<{
    readonly ok: true;
    readonly subscribed: true;
    readonly subscription_count: number;
  }>;
  unsubscribe(
    deviceId: string,
    endpoint?: string | undefined,
  ): {
    readonly ok: true;
    readonly subscribed: false;
    readonly subscription_count: number;
  };
  sendTest(
    deviceId: string,
    endpoint?: string | undefined,
  ): Promise<{
    readonly ok: true;
    readonly sent: number;
    readonly failed: number;
    readonly removed: number;
  }>;
  removeDeviceSubscriptions(deviceId: string): number;
  resetForDayZero(): void;
}

const PushSubscribeSchema = z
  .object({
    endpoint: z.string().min(1).max(2048),
    keys: z
      .object({
        p256dh: z.string().min(1).max(256),
        auth: z.string().min(1).max(128),
      })
      .strict(),
    user_agent: z.string().max(300).optional(),
  })
  .strict();

const OptionalEndpointBodySchema = z
  .object({
    endpoint: z.string().min(1).max(2048).optional(),
  })
  .strict();

async function parseOptionalEndpointBody(c: {
  req: { text(): Promise<string> };
}): Promise<string | undefined> {
  const raw = (await c.req.text()).trim();
  if (!raw) return undefined;
  const parsed = safeJsonParse<unknown>(raw);
  const validated = OptionalEndpointBodySchema.safeParse(parsed);
  if (!validated.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid request payload', {
      details: { issues: validated.error.issues },
    });
  }
  return validated.data.endpoint;
}

export function registerPushRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  app.get('/api/push/status', (c) => {
    c.header('Cache-Control', 'no-store');
    const session = c.get('session');
    const endpoint = c.req.query('endpoint')?.trim() || undefined;
    if (!deps.webPush) {
      return c.json({
        supported: false,
        public_key: null,
        subscribed: false,
        subscription_count: 0,
      });
    }
    return c.json(deps.webPush.getStatus(session.deviceId, endpoint));
  });

  app.post('/api/push/subscribe', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!deps.webPush) {
      throw new AiloraError('ERR_INTERNAL', 'Web push notifications are not configured', {
        httpStatus: 503,
      });
    }
    const session = c.get('session');
    const body = await parseJsonRequest(c, PushSubscribeSchema);
    const result = await deps.webPush.subscribe({
      deviceId: session.deviceId,
      endpoint: body.endpoint,
      keys: body.keys,
      userAgent: body.user_agent ?? c.req.header('user-agent'),
    });
    return c.json(result);
  });

  app.delete('/api/push/subscribe', async (c) => {
    c.header('Cache-Control', 'no-store');
    const session = c.get('session');
    const bodyEndpoint = await parseOptionalEndpointBody(c);
    const endpoint = bodyEndpoint ?? (c.req.query('endpoint')?.trim() || undefined);
    if (!deps.webPush) {
      const store = new PushSubscriptionStore(deps.db);
      store.deleteSubscription(session.deviceId, endpoint);
      return c.json({
        ok: true,
        subscribed: false,
        subscription_count: store.countForDevice(session.deviceId),
      });
    }
    return c.json(deps.webPush.unsubscribe(session.deviceId, endpoint));
  });

  app.post('/api/push/test', async (c) => {
    c.header('Cache-Control', 'no-store');
    if (!deps.webPush) {
      throw new AiloraError('ERR_INTERNAL', 'Web push notifications are not configured', {
        httpStatus: 503,
      });
    }
    const session = c.get('session');
    const endpoint = await parseOptionalEndpointBody(c);
    const result = await deps.webPush.sendTest(session.deviceId, endpoint);
    return c.json(result);
  });
}
