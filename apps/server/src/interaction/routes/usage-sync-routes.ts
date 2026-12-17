import { Hono } from 'hono';
import { startOfLocalDayIso, type HonoEnv, type InteractionRouteDeps } from './shared.js';

export function registerUsageSyncRoutes(app: Hono<HonoEnv>, deps: InteractionRouteDeps): void {
  app.get('/api/usage/summary', (c) => {
    const since = c.req.query('since');
    const range = c.req.query('range');
    const tzRow = deps.db.prepare('SELECT timezone FROM user_state WHERE id = 1').get() as
      { timezone: string } | undefined;
    const userTimeZone = tzRow?.timezone || 'UTC';
    let resolvedSince = since;
    if (!resolvedSince && range && range !== 'all') {
      const now = Date.now();
      if (range === 'today') {
        resolvedSince = startOfLocalDayIso(now, userTimeZone);
      } else if (range === '7d') {
        resolvedSince = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString();
      } else if (range === '30d') {
        resolvedSince = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString();
      }
    }
    const breakdown = deps.gateway.getUsageBreakdown(resolvedSince, userTimeZone);
    return c.json({
      range: range ?? (resolvedSince ? 'custom' : 'all'),
      items: breakdown.by_model,
      totals: breakdown.totals,
      by_plane: breakdown.by_plane,
      by_layer: breakdown.by_layer,
      daily: breakdown.daily,
      by_model: breakdown.by_model,
    });
  });

  app.get('/api/sync/events', (c) => {
    const sinceRaw = c.req.query('since_seq') ?? '0';
    const sinceSeq = Number.parseInt(sinceRaw, 10);
    const events = deps.wsHub.readEventsSince(sinceSeq);
    return c.json({ items: events, next_seq: events.at(-1)?.seq ?? sinceSeq });
  });
}
