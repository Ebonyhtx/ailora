import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  BUNDLE_SANDBOX_FALLBACK,
  BUNDLE_SANDBOX_PRIMARY,
  BundlePreviewDescriptorSchema,
  BundlePreviewInfoSchema,
  buildOpaqueBundleCsp,
  buildPrimaryBundleCsp,
  type BundleManifest,
  type BundlePreviewDescriptor,
  type BundlePreviewInfo,
  type BundlePreviewMode,
} from '@ailora/protocol';
import {
  bundleOriginTemplate,
  primaryBundleOrigin,
  type ParsedBundleOrigin,
} from '../config/bundle-origin.js';
import {
  BUNDLE_OPAQUE_SHIM_FILENAME,
  BUNDLE_OPAQUE_SHIM_SCRIPT,
  injectOpaqueBundleEntryHtml,
  loadStoredBundleManifest,
  readStoredBundleFile,
  rewriteOpaqueBundleCss,
} from '../config/bundle-static.js';

export interface BundlePreviewServiceOptions {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly baseOrigin?: ParsedBundleOrigin | undefined;
  readonly mode: BundlePreviewMode;
  readonly secret: string;
  readonly configuredMainOrigin?: string | undefined;
  /** Explicit additional trusted frame-ancestors (e.g. loopback aliases on the same port). */
  readonly configuredFrameAncestors?: readonly string[] | undefined;
  readonly now?: (() => number) | undefined;
}

interface BundleRequestContext {
  readonly req: {
    readonly method: string;
    readonly url: string;
    header(name: string): string | undefined;
  };
}

interface FallbackTokenPayload {
  readonly v: 1;
  readonly i: string;
  readonly b: string;
  readonly n: string;
  readonly e: number;
  readonly fo: string;
}

interface BundleRow {
  readonly id: string;
  readonly title: string;
  readonly storage_path: string;
  readonly bundle_manifest_json: string;
  readonly presentation_surface: string;
}

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TOKEN_LENGTH = 1024;
const SAFE_ORIGIN_RE = /^https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i;

function encodeBase64Url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url');
}

function decodeBase64Url(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    return Buffer.from(value, 'base64url');
  } catch {
    return null;
  }
}

function encodeBundlePath(relPath: string): string {
  return relPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/** Redacts capability tokens from request paths before logging. */
export function redactBundlePreviewPath(path: string): string {
  if (path === '/bundle-preview') return path;
  if (path.startsWith('/bundle-preview/')) return '/bundle-preview/[redacted]';
  return path;
}

/** Only a syntactically valid fallback token may enter a path-scoped CSP header. */
function safeFallbackTokenForCsp(token: string): string {
  return token.length <= MAX_TOKEN_LENGTH && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token)
    ? token
    : '__invalid__';
}

/** Reserved main-host paths are rejected after path decoding, before any bundle lookup. */
function isReservedBundleRequestPath(path: string): boolean {
  return path === 'api' || path.startsWith('api/') || path === 'healthz';
}

/**
 * Decodes a request pathname strictly against the bundle manifest namespace. Encoded slashes,
 * backslashes, NUL bytes, dot segments and duplicate/trailing empty segments are rejected.
 * Returns `''` only for the root path (mapped to the bundle entry by the caller).
 */
export function decodeBundleRequestPath(rawPathname: string): string | null {
  if (rawPathname.includes('\0')) return null;
  if (rawPathname === '') return '';
  const withoutLeading = rawPathname.startsWith('/') ? rawPathname.slice(1) : rawPathname;
  if (withoutLeading === '') return '';
  if (/%2f|%5c|%00/i.test(withoutLeading)) return null;
  const segments = withoutLeading.split('/');
  const decodedSegments: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (
      decoded === '' ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      return null;
    }
    decodedSegments.push(decoded);
  }
  return decodedSegments.join('/');
}

function sanitizeOrigin(raw: string | undefined): string {
  if (!raw) return 'http://localhost';
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!SAFE_ORIGIN_RE.test(trimmed)) return 'http://localhost';
  return trimmed;
}

function contentTypeFor(mimeType: string, path: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith('text/html') || /\.html?$/i.test(path)) return 'text/html; charset=utf-8';
  if (
    lower.startsWith('text/javascript') ||
    lower.startsWith('application/javascript') ||
    /\.(?:m?js|cjs)$/i.test(path)
  ) {
    return 'text/javascript; charset=utf-8';
  }
  if (lower.startsWith('text/css') || /\.css$/i.test(path)) return 'text/css; charset=utf-8';
  if (lower.startsWith('application/json') || /\.map$/i.test(path)) {
    return 'application/json; charset=utf-8';
  }
  if (lower.includes('wasm')) return 'application/wasm';
  return mimeType || 'application/octet-stream';
}

function baseSecurityHeaders(): Record<string, string> {
  return {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), payment=()',
  };
}

/**
 * Serves read-only app bundles over the isolated per-bundle host (primary, iframe carries
 * `allow-scripts allow-same-origin`) or over a tokenized main-host fallback path framed with
 * `sandbox="allow-scripts"` (opaque origin). Preview responses never read or set cookies and
 * never expose `/api/*`.
 */
export class BundlePreviewService {
  private readonly db: DatabaseSync;
  private readonly dataDir: string;
  private readonly baseOrigin: ParsedBundleOrigin | undefined;
  private readonly mode: BundlePreviewMode;
  private readonly secret: string;
  private readonly configuredMainOrigin: string | undefined;
  private readonly configuredFrameAncestors: readonly string[];
  private readonly now: () => number;

  constructor(options: BundlePreviewServiceOptions) {
    this.db = options.db;
    this.dataDir = options.dataDir;
    this.baseOrigin = options.baseOrigin;
    this.mode = options.mode;
    this.secret = options.secret;
    this.configuredMainOrigin = options.configuredMainOrigin;
    this.configuredFrameAncestors = (options.configuredFrameAncestors ?? [])
      .map((origin) => origin.trim().replace(/\/+$/, ''))
      .filter((origin) => {
        if (!SAFE_ORIGIN_RE.test(origin)) return false;
        try {
          return new URL(origin).origin === origin;
        } catch {
          return false;
        }
      });
    this.now = options.now ?? Date.now;
  }

  get primaryBaseHost(): string | undefined {
    return this.baseOrigin?.hostname;
  }

  get configuredMode(): BundlePreviewMode {
    return this.mode;
  }

  mainOriginForRequest(c: BundleRequestContext): string {
    return this.originForRequest(c);
  }

  private originForRequest(c: BundleRequestContext): string {
    if (this.configuredMainOrigin) return sanitizeOrigin(this.configuredMainOrigin);
    const forwardedProto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    const protocol =
      forwardedProto === 'https' || forwardedProto === 'http'
        ? forwardedProto
        : (() => {
            try {
              return new URL(c.req.url).protocol.replace(':', '');
            } catch {
              return 'http';
            }
          })();
    const host =
      c.req.header('x-forwarded-host')?.split(',')[0]?.trim() ||
      c.req.header('host')?.trim() ||
      (() => {
        try {
          return new URL(c.req.url).host;
        } catch {
          return 'localhost';
        }
      })();
    return sanitizeOrigin(`${protocol}://${host}`);
  }

  info(): BundlePreviewInfo {
    return BundlePreviewInfoSchema.parse({
      mode: this.mode,
      primary_origin_template: this.baseOrigin ? bundleOriginTemplate(this.baseOrigin) : null,
      opaque_fallback_available: this.mode !== 'per_bundle',
    });
  }

  private sign(data: string): string {
    return createHmac('sha256', this.secret).update(data, 'utf8').digest('base64url');
  }

  private createToken(payload: FallbackTokenPayload): string {
    const body = encodeBase64Url(JSON.stringify(payload));
    return `${body}.${this.sign(body)}`;
  }

  private verifyToken(token: string): FallbackTokenPayload | null {
    if (!token || token.length > MAX_TOKEN_LENGTH) return null;
    const dot = token.indexOf('.');
    if (dot <= 0 || dot !== token.lastIndexOf('.')) return null;
    const body = token.slice(0, dot);
    const signature = token.slice(dot + 1);
    const expected = this.sign(body);
    const providedBuf = Buffer.from(signature, 'utf8');
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (providedBuf.byteLength !== expectedBuf.byteLength) return null;
    if (!timingSafeEqual(providedBuf, expectedBuf)) return null;
    const decoded = decodeBase64Url(body);
    if (!decoded) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(decoded.toString('utf8')) as unknown;
    } catch {
      return null;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    if (
      obj['v'] !== 1 ||
      typeof obj['i'] !== 'string' ||
      !/^[a-zA-Z0-9_-]{3,128}$/.test(obj['i']) ||
      typeof obj['b'] !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{6,46}[a-z0-9]$/.test(obj['b']) ||
      typeof obj['n'] !== 'string' ||
      obj['n'].length < 16 ||
      typeof obj['e'] !== 'number' ||
      typeof obj['fo'] !== 'string' ||
      !SAFE_ORIGIN_RE.test(obj['fo'])
    ) {
      return null;
    }
    if (obj['e'] <= this.now()) return null;
    return {
      v: 1,
      i: obj['i'],
      b: obj['b'],
      n: obj['n'],
      e: obj['e'],
      fo: obj['fo'],
    };
  }

  private loadItemBundle(
    itemId: string,
    expectedBundleId?: string,
  ): {
    readonly item: BundleRow;
    readonly bundleId: string;
    readonly manifest: BundleManifest;
  } | null {
    const row = this.db
      .prepare(
        `SELECT id, title, storage_path, bundle_manifest_json, presentation_surface
         FROM library_items WHERE id = ? AND deleted_at IS NULL`,
      )
      .get(itemId) as BundleRow | undefined;
    if (!row || row.presentation_surface !== 'app_bundle') return null;
    if (expectedBundleId !== undefined && row.storage_path !== `bundles/${expectedBundleId}`) {
      return null;
    }
    const loaded = loadStoredBundleManifest(row.storage_path, row.bundle_manifest_json);
    if (!loaded.ok || !loaded.bundleId || !loaded.manifest) return null;
    if (expectedBundleId !== undefined && loaded.bundleId !== expectedBundleId) return null;
    return { item: row, bundleId: loaded.bundleId, manifest: loaded.manifest };
  }

  private loadBundleByStoragePath(
    bundleId: string,
  ): { readonly item: BundleRow; readonly manifest: BundleManifest } | null {
    const row = this.db
      .prepare(
        `SELECT id, title, storage_path, bundle_manifest_json, presentation_surface
         FROM library_items
         WHERE presentation_surface = 'app_bundle' AND deleted_at IS NULL AND storage_path = ?
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(`bundles/${bundleId}`) as BundleRow | undefined;
    if (!row) return null;
    const loaded = loadStoredBundleManifest(row.storage_path, row.bundle_manifest_json);
    if (!loaded.ok || loaded.bundleId !== bundleId || !loaded.manifest) return null;
    return { item: row, manifest: loaded.manifest };
  }

  /**
   * Builds the authenticated preview descriptor for a collection item. `app_bundle` rows get
   * the isolated per-bundle target, an opaque fallback target, or both (auto + probe_url).
   */
  buildDescriptor(itemId: string, mainOrigin: string, nowMs = this.now()): BundlePreviewDescriptor {
    const loaded = this.loadItemBundle(itemId);
    if (!loaded) {
      throw new AiloraError('ERR_NOT_FOUND', `App bundle "${itemId}" not found`);
    }
    const { item, manifest } = loaded;
    const origin = sanitizeOrigin(mainOrigin);
    const entryPath = manifest.entry;
    const encodedEntry = encodeBundlePath(entryPath);

    const hasPrimary = this.baseOrigin !== undefined && this.mode !== 'opaque_fallback';
    const primary = hasPrimary
      ? (() => {
          const bundleOrigin = primaryBundleOrigin(this.baseOrigin!, loaded.bundleId);
          return {
            entry_url: `${bundleOrigin}/${encodedEntry}`,
            sandbox: BUNDLE_SANDBOX_PRIMARY,
            ...(this.mode === 'auto'
              ? { probe_url: `${bundleOrigin}/__ailora_bundle_probe__` }
              : {}),
          };
        })()
      : undefined;

    if (this.mode === 'per_bundle' && !primary) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'per_bundle preview mode requires a configured AILORA_BUNDLE_ORIGIN',
      );
    }

    const fallbackToken = this.createToken({
      v: 1,
      i: item.id,
      b: loaded.bundleId,
      n: randomBytes(16).toString('hex'),
      e: nowMs + TOKEN_TTL_MS,
      fo: origin,
    });
    const fallbackEntryUrl = `${origin}/bundle-preview/${fallbackToken}/${encodedEntry}`;
    const fallbackTarget = {
      entry_url: fallbackEntryUrl,
      sandbox: BUNDLE_SANDBOX_FALLBACK,
    };

    if (this.mode === 'per_bundle') {
      return BundlePreviewDescriptorSchema.parse({
        library_item_id: item.id,
        presentation_surface: 'app_bundle',
        bundle_id: loaded.bundleId,
        entry_path: entryPath,
        mode: 'per_bundle',
        primary,
      });
    }
    if (this.mode === 'opaque_fallback') {
      return BundlePreviewDescriptorSchema.parse({
        library_item_id: item.id,
        presentation_surface: 'app_bundle',
        bundle_id: loaded.bundleId,
        entry_path: entryPath,
        mode: 'opaque_fallback',
        fallback: fallbackTarget,
      });
    }
    if (!primary) {
      // Auto mode with no usable primary base degrades honestly to opaque fallback.
      return BundlePreviewDescriptorSchema.parse({
        library_item_id: item.id,
        presentation_surface: 'app_bundle',
        bundle_id: loaded.bundleId,
        entry_path: entryPath,
        mode: 'opaque_fallback',
        fallback: fallbackTarget,
      });
    }
    return BundlePreviewDescriptorSchema.parse({
      library_item_id: item.id,
      presentation_surface: 'app_bundle',
      bundle_id: loaded.bundleId,
      entry_path: entryPath,
      mode: 'auto',
      primary,
      fallback: fallbackTarget,
    });
  }

  private primaryMainOriginForRequest(_c: BundleRequestContext, override?: string): string {
    // Never reflect untrusted Referer headers into CSP frame-ancestors.
    return sanitizeOrigin(override ?? this.configuredMainOrigin ?? 'http://localhost');
  }

  private primaryFrameAncestorsForRequest(
    c: BundleRequestContext,
    override?: string,
  ): readonly string[] {
    const primary = this.primaryMainOriginForRequest(c, override);
    return [...new Set([primary, ...this.configuredFrameAncestors])];
  }

  private opaqueFrameAncestors(baseOrigin: string): readonly string[] {
    return [...new Set([baseOrigin, ...this.configuredFrameAncestors])];
  }

  private primaryErrorHeaders(frameAncestors: string | readonly string[]): Record<string, string> {
    return {
      ...baseSecurityHeaders(),
      'cache-control': 'no-store',
      'content-security-policy': buildPrimaryBundleCsp(frameAncestors),
      'cross-origin-resource-policy': 'same-origin',
      'cross-origin-opener-policy': 'same-origin',
    };
  }

  private primaryErrorResponse(
    c: BundleRequestContext,
    status: 404 | 405,
    mainOriginOverride?: string,
    extraHeaders?: Record<string, string>,
  ): Response {
    const ancestors = this.primaryFrameAncestorsForRequest(c, mainOriginOverride);
    return new Response(status === 405 ? 'Method Not Allowed' : 'Not Found', {
      status,
      headers: { ...this.primaryErrorHeaders(ancestors), ...extraHeaders },
    });
  }

  private opaqueFallbackErrorResponse(
    c: BundleRequestContext,
    token: string,
    status: 404 | 405,
    payload?: FallbackTokenPayload,
    extraHeaders?: Record<string, string>,
  ): Response {
    const origin = this.originForRequest(c);
    const safeToken = safeFallbackTokenForCsp(token);
    const csp = buildOpaqueBundleCsp(
      `${origin}/bundle-preview/${safeToken}/`,
      this.opaqueFrameAncestors(payload?.fo ?? origin),
    );
    return new Response(status === 405 ? 'Method Not Allowed' : 'Not Found', {
      status,
      headers: {
        ...baseSecurityHeaders(),
        'cache-control': 'no-store',
        'content-security-policy': csp,
        'cross-origin-resource-policy': 'cross-origin',
        'access-control-allow-origin': '*',
        ...extraHeaders,
      },
    });
  }

  private responseHeaders(
    mode: 'primary' | 'opaque',
    mimeType: string,
    path: string,
    sha256: string,
    options: {
      readonly isEntry: boolean;
      readonly csp?: string | undefined;
    },
  ): Record<string, string> {
    const headers: Record<string, string> = {
      ...baseSecurityHeaders(),
      'content-type': contentTypeFor(mimeType, path),
      'cache-control':
        mode === 'opaque'
          ? 'no-store'
          : options.isEntry
            ? 'no-cache'
            : 'public, max-age=31536000, immutable',
      etag: `"${sha256}"`,
    };
    if (mode === 'primary') {
      headers['cross-origin-resource-policy'] = 'same-origin';
      headers['cross-origin-opener-policy'] = 'same-origin';
      if (options.csp) headers['content-security-policy'] = options.csp;
    } else {
      headers['cross-origin-resource-policy'] = 'cross-origin';
      headers['access-control-allow-origin'] = '*';
      if (options.csp) headers['content-security-policy'] = options.csp;
    }
    return headers;
  }

  private notModifiedResponse(headers: Record<string, string>): Response {
    const outHeaders = { ...headers };
    delete outHeaders['content-type'];
    delete outHeaders['content-length'];
    return new Response(null, { status: 304, headers: outHeaders });
  }

  /** Primary-host failure for an unknown/bare host in the configured bundle namespace. */
  handleUnknownBundleHost(c: BundleRequestContext): Response {
    return this.primaryErrorResponse(c, 404);
  }

  /** Catch-all fallback miss (for example `/bundle-preview` or malformed token paths). */
  handleFallbackMiss(c: BundleRequestContext, rawPathname: string): Response {
    const match = /^\/bundle-preview\/([^/]+)(?:\/|$)/u.exec(rawPathname);
    return this.opaqueFallbackErrorResponse(c, match?.[1] ?? '', 404);
  }

  handleHostRequest(
    c: BundleRequestContext,
    bundleId: string,
    mainOriginOverride?: string,
  ): Response {
    const mainOrigin = this.primaryMainOriginForRequest(c, mainOriginOverride);
    const frameAncestors = this.primaryFrameAncestorsForRequest(c, mainOriginOverride);
    if (this.mode === 'opaque_fallback') {
      return this.primaryErrorResponse(c, 404, mainOrigin);
    }
    const method = c.req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return this.primaryErrorResponse(c, 405, mainOrigin, { allow: 'GET, HEAD' });
    }
    let pathname: string;
    try {
      pathname = new URL(c.req.url).pathname;
    } catch {
      return this.primaryErrorResponse(c, 404, mainOrigin);
    }
    if (pathname === '/__ailora_bundle_probe__') {
      return new Response(null, {
        status: 204,
        headers: {
          ...this.primaryErrorHeaders(frameAncestors),
          // CORS-readable marker probe: rejects misrouted/404 hosts instead of accepting any opaque response.
          'cross-origin-resource-policy': 'cross-origin',
          'access-control-allow-origin': '*',
          'access-control-expose-headers': 'x-ailora-bundle-probe',
          'x-ailora-bundle-probe': '1',
        },
      });
    }
    const decoded = decodeBundleRequestPath(pathname);
    if (decoded === null) return this.primaryErrorResponse(c, 404, mainOrigin);
    if (decoded !== '' && isReservedBundleRequestPath(decoded)) {
      return this.primaryErrorResponse(c, 404, mainOrigin);
    }
    const loaded = this.loadBundleByStoragePath(bundleId);
    if (!loaded) return this.primaryErrorResponse(c, 404, mainOrigin);
    const requested = decoded === '' ? loaded.manifest.entry : decoded;
    if (isReservedBundleRequestPath(requested)) {
      return this.primaryErrorResponse(c, 404, mainOrigin);
    }
    let file;
    try {
      file = readStoredBundleFile(this.dataDir, `bundles/${bundleId}`, loaded.manifest, requested);
    } catch {
      return this.primaryErrorResponse(c, 404, mainOrigin);
    }
    const isEntry = requested === loaded.manifest.entry;
    const csp = buildPrimaryBundleCsp(frameAncestors);
    const headers = this.responseHeaders('primary', file.mime_type, requested, file.sha256, {
      isEntry,
      csp,
    });
    if (c.req.header('if-none-match') === headers['etag']) {
      return this.notModifiedResponse(headers);
    }
    headers['content-length'] = String(file.bytes.byteLength);
    return new Response(method === 'HEAD' ? null : file.bytes, { status: 200, headers });
  }

  handleFallbackRequest(c: BundleRequestContext, token: string, rawPathname: string): Response {
    const method = c.req.method.toUpperCase();
    let payload: FallbackTokenPayload | null = null;
    const errorResponse = (status: 404 | 405, extraHeaders?: Record<string, string>): Response =>
      this.opaqueFallbackErrorResponse(c, token, status, payload ?? undefined, extraHeaders);
    if (method !== 'GET' && method !== 'HEAD') {
      return errorResponse(405, { allow: 'GET, HEAD' });
    }
    payload = this.verifyToken(token);
    if (!payload) return errorResponse(404);
    const loaded = this.loadItemBundle(payload.i, payload.b);
    if (!loaded) return errorResponse(404);
    const prefix = `/bundle-preview/${token}/`;
    if (!rawPathname.startsWith(prefix)) return errorResponse(404);
    const restRaw = rawPathname.slice(prefix.length);
    const decoded = decodeBundleRequestPath(restRaw);
    if (decoded === null) return errorResponse(404);
    if (decoded !== '' && isReservedBundleRequestPath(decoded)) {
      return errorResponse(404);
    }
    const requested = decoded === '' ? loaded.manifest.entry : decoded;
    if (isReservedBundleRequestPath(requested)) {
      return errorResponse(404);
    }

    const origin = this.originForRequest(c);
    const pathSource = `${origin}/bundle-preview/${safeFallbackTokenForCsp(token)}/`;
    const csp = buildOpaqueBundleCsp(pathSource, this.opaqueFrameAncestors(payload.fo));

    if (requested === BUNDLE_OPAQUE_SHIM_FILENAME) {
      const bytes = Buffer.from(BUNDLE_OPAQUE_SHIM_SCRIPT, 'utf8');
      const sha = createHash('sha256').update(bytes).digest('hex');
      const headers = this.responseHeaders('opaque', 'text/javascript', requested, sha, {
        isEntry: false,
        csp,
      });
      if (c.req.header('if-none-match') === headers['etag']) {
        return this.notModifiedResponse(headers);
      }
      headers['cache-control'] = 'no-store';
      headers['content-length'] = String(bytes.byteLength);
      return new Response(method === 'HEAD' ? null : bytes, { status: 200, headers });
    }

    let file;
    try {
      file = readStoredBundleFile(this.dataDir, `bundles/${payload.b}`, loaded.manifest, requested);
    } catch {
      return errorResponse(404);
    }
    const isEntry = requested === loaded.manifest.entry;
    let bytes = file.bytes;
    let sha256 = file.sha256;
    const lowerMime = file.mime_type.toLowerCase();
    const lowerRequested = requested.toLowerCase();
    if (
      lowerMime.startsWith('text/html') ||
      lowerRequested.endsWith('.html') ||
      lowerRequested.endsWith('.htm')
    ) {
      // Rewrite every bundled HTML document, not only the entry, so secondary pages
      // navigated inside the sandbox stay on the token path and receive the same shim.
      const html = injectOpaqueBundleEntryHtml(file.bytes.toString('utf8'), prefix);
      bytes = Buffer.from(html, 'utf8');
      sha256 = createHash('sha256').update(bytes).digest('hex');
    } else if (lowerMime.startsWith('text/css') || lowerRequested.endsWith('.css')) {
      // Vite default builds can emit root-absolute CSS url(/...) assets; keep them on the token
      // path in opaque fallback where path-scoped CSP otherwise blocks the main-host root.
      const css = rewriteOpaqueBundleCss(file.bytes.toString('utf8'), prefix);
      bytes = Buffer.from(css, 'utf8');
      sha256 = createHash('sha256').update(bytes).digest('hex');
    }
    const headers = this.responseHeaders('opaque', file.mime_type, requested, sha256, {
      isEntry,
      csp,
    });
    if (c.req.header('if-none-match') === headers['etag']) {
      return this.notModifiedResponse(headers);
    }
    headers['content-length'] = String(bytes.byteLength);
    return new Response(method === 'HEAD' ? null : bytes, { status: 200, headers });
  }
}

export function hasBundleStorage(dataDir: string, storagePath: string): boolean {
  try {
    if (!storagePath.startsWith('bundles/')) return false;
    const dir = `${dataDir}/${storagePath}`;
    return existsSync(dir) && lstatSync(dir).isDirectory();
  } catch {
    return false;
  }
}
