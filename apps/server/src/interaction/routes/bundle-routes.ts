import { Hono, type Context } from 'hono';
import type { BundlePreviewService } from '../bundle-preview.js';
import type { HonoEnv, InteractionRouteDeps } from './shared.js';

/**
 * Authenticated bundle preview metadata endpoints plus the unauthenticated tokenized
 * opaque-fallback static route. The fallback route never touches session cookies and never
 * authorizes `/api/*`; the token is an unforgeable capability for one bundle's files only.
 */
export function registerBundleRoutes(
  app: Hono<HonoEnv>,
  deps: InteractionRouteDeps,
  bundlePreview: BundlePreviewService,
): void {
  void deps;
  app.get('/api/bundle-preview/info', (c) => c.json(bundlePreview.info()));

  app.get('/api/library/:id/bundle-preview', (c) => {
    const id = c.req.param('id');
    const mainOrigin = bundlePreview.mainOriginForRequest(c);
    return c.json(bundlePreview.buildDescriptor(id, mainOrigin));
  });

  const fallback = (c: Context<HonoEnv>) => {
    const url = new URL(c.req.url);
    const token = c.req.param('token') ?? '';
    return bundlePreview.handleFallbackRequest(c, token, url.pathname);
  };
  app.all('/bundle-preview/:token/*', fallback);
  app.all('/bundle-preview/:token', fallback);
  const fallbackMiss = (c: Context<HonoEnv>) =>
    bundlePreview.handleFallbackMiss(c, new URL(c.req.url).pathname);
  app.all('/bundle-preview', fallbackMiss);
  app.all('/bundle-preview/*', fallbackMiss);
}
