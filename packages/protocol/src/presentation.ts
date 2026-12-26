import { z } from 'zod';

/**
 * Normalizes a plain-text UI/run/deliverable title by stripping inline Markdown syntax
 * (`**bold**`, `__bold__`, `*italic*`, `` `code` ``, `~~strike~~`, `[label](url)`,
 * leading heading/quote markers, and stray unclosed `**` left by truncation) without
 * mangling normal filenames or snake_case identifiers (ADR-0096).
 */
export function stripInlineMarkdownForPlainTitle(raw: string | null | undefined): string {
  if (!raw) return '';
  let text = raw.replace(/\r\n?/g, ' ').replace(/\n+/g, ' ').trim();
  // Images & links -> keep readable label text
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // Inline code spans -> keep inner text
  text = text.replace(/`+([^`]+)`+/g, '$1');
  // Paired bold / strike / italic with Unicode-aware word boundaries to protect CJK underscore
  // filenames (测试_文件_名称), Python dunder names (__init__.py), snake_case, and math (2 * 3 * 4).
  text = text.replace(/\*\*([^\s*](?:[^*\n]*[^\s*])?)\*\*/g, '$1');
  text = text.replace(
    /(?<![\p{L}\p{N}_.])__([^\s_](?:[^_\n]*[^\s_])?)__(?![\p{L}\p{N}_.])/gu,
    '$1',
  );
  text = text.replace(/~~([^\s~](?:[^~\n]*[^\s~])?)~~/g, '$1');
  text = text.replace(/(?<![\p{L}\p{N}*])\*([^\s*](?:[^*\n]*[^\s*])?)\*(?![\p{L}\p{N}*])/gu, '$1');
  text = text.replace(/(?<![\p{L}\p{N}_.])_([^\s_](?:[^_\n]*[^\s_])?)_(?![\p{L}\p{N}_.])/gu, '$1');
  // Strip stray unclosed ** / ~~ / backticks (e.g. from mid-span truncation); keep __ intact for dunder names
  text = text.replace(/\*\*|~~|`/g, '');
  // Strip leading Markdown heading / blockquote / bullet prefixes
  text = text.replace(/^(?:#{1,6}\s+|>\s+|[-*+]\s+)+/, '');
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Presentation surfaces (ADR-0069 Phase 2).
 *
 * `micro_card` is the existing self-contained inline HTML preview rendered inside a null-origin
 * `<iframe sandbox="allow-scripts">` (1 MiB limit). `app_bundle` is a multi-file bundle served
 * from an isolated per-bundle origin (or an opaque-origin fallback), supporting ESM, WASM,
 * Web Workers and assets without conflating them with the small inline card surface.
 */
export const PRESENTATION_SURFACES = ['micro_card', 'app_bundle'] as const;
export const PresentationSurfaceSchema = z.enum(PRESENTATION_SURFACES);
export type PresentationSurface = z.infer<typeof PresentationSurfaceSchema>;

/** Existing inline micro-card ceiling (kept equal to MAX_BOARD_HTML_BYTES). */
export const MICRO_CARD_MAX_BYTES = 1_048_576;

/** Application-layer starting limits for app bundles (probe B may calibrate). */
export const APP_BUNDLE_MAX_BYTES = 64 * 1024 * 1024;
export const APP_BUNDLE_MAX_FILE_BYTES = 16 * 1024 * 1024;
export const APP_BUNDLE_MAX_FILES = 500;
export const BUNDLE_MANIFEST_SCHEMA_VERSION = 1 as const;

/** Sandbox attributes for the primary (per-bundle subdomain) surface. */
export const BUNDLE_SANDBOX_PRIMARY = 'allow-scripts allow-same-origin';
/** Sandbox attributes for the opaque-origin fallback (no allow-same-origin ever). */
export const BUNDLE_SANDBOX_FALLBACK = 'allow-scripts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** A clean, relative POSIX path inside a bundle (no absolute path, traversal or empty segments). */
export const BundleRelativePathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => {
    if (value.includes('\\') || hasControlCharacters(value)) return false;
    if (value.startsWith('/')) return false;
    if (/^[a-zA-Z]:/.test(value)) return false;
    const segments = value.split('/');
    return segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..');
  }, 'Bundle paths must be clean relative POSIX paths');

const MIME_TYPE_RE =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*(?: *; *[A-Za-z0-9!#$&^_.+-]+=[A-Za-z0-9!#$&^_.+"-]+)*$/;

function isValidBundleMimeType(value: string): boolean {
  return !hasControlCharacters(value) && MIME_TYPE_RE.test(value);
}

export const BundleManifestFileSchema = z
  .object({
    path: BundleRelativePathSchema,
    bytes: z.number().int().nonnegative().max(APP_BUNDLE_MAX_FILE_BYTES),
    sha256: z.string().regex(SHA256_HEX_RE),
    mime_type: z
      .string()
      .min(1)
      .max(160)
      .refine(isValidBundleMimeType, 'Invalid bundle MIME type')
      .optional(),
  })
  .strict();
export type BundleManifestFile = z.infer<typeof BundleManifestFileSchema>;

export const BundleManifestSchema = z
  .object({
    schema_version: z.literal(BUNDLE_MANIFEST_SCHEMA_VERSION),
    entry: z.literal('index.html'),
    files: z.array(BundleManifestFileSchema).min(1).max(APP_BUNDLE_MAX_FILES),
    total_bytes: z.number().int().nonnegative().max(APP_BUNDLE_MAX_BYTES),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>();
    let sum = 0;
    for (const file of manifest.files) {
      if (seen.has(file.path)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['files'],
          message: `Duplicate bundle file path "${file.path}"`,
        });
      }
      seen.add(file.path);
      sum += file.bytes;
    }
    if (!seen.has(manifest.entry)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['entry'],
        message: `Bundle entry "${manifest.entry}" is not present in files`,
      });
    }
    if (sum !== manifest.total_bytes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['total_bytes'],
        message: `Bundle total_bytes (${manifest.total_bytes}) does not equal file byte sum (${sum})`,
      });
    }
    if (sum > APP_BUNDLE_MAX_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['total_bytes'],
        message: `Bundle exceeds the ${APP_BUNDLE_MAX_BYTES}-byte limit`,
      });
    }
  });
export type BundleManifest = z.infer<typeof BundleManifestSchema>;

/** Bundle preview selection returned by the authenticated preview-info endpoint. */
export const BundlePreviewModeSchema = z.enum(['per_bundle', 'opaque_fallback', 'auto']);
export type BundlePreviewMode = z.infer<typeof BundlePreviewModeSchema>;

export const BundlePreviewTargetSchema = z
  .object({
    entry_url: z.string().min(1).max(4096),
    sandbox: z.enum([BUNDLE_SANDBOX_PRIMARY, BUNDLE_SANDBOX_FALLBACK]),
    probe_url: z.string().min(1).max(4096).optional(),
  })
  .strict();

export const BundlePreviewDescriptorSchema = z
  .object({
    library_item_id: z.string().min(1).max(128),
    presentation_surface: PresentationSurfaceSchema,
    bundle_id: z.string().min(1).max(128).optional(),
    entry_path: z.string().min(1).max(512),
    mode: BundlePreviewModeSchema,
    primary: BundlePreviewTargetSchema.optional(),
    fallback: BundlePreviewTargetSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.presentation_surface === 'app_bundle') {
      if (value.mode === 'per_bundle' && !value.primary) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['primary'],
          message: 'per_bundle mode requires a primary preview target',
        });
      }
      if (value.mode === 'opaque_fallback' && !value.fallback) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['fallback'],
          message: 'opaque_fallback mode requires a fallback preview target',
        });
      }
      if (value.mode === 'auto' && (!value.primary || !value.fallback)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['mode'],
          message: 'auto mode requires both primary and fallback preview targets',
        });
      }
    }
  });
export type BundlePreviewDescriptor = z.infer<typeof BundlePreviewDescriptorSchema>;

export const BundlePreviewInfoSchema = z
  .object({
    mode: BundlePreviewModeSchema,
    primary_origin_template: z.string().min(1).max(512).nullable(),
    opaque_fallback_available: z.boolean(),
  })
  .strict();
export type BundlePreviewInfo = z.infer<typeof BundlePreviewInfoSchema>;

function sanitizeCspOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/[;\r\n\s]+/g, '');
  try {
    const parsed = new URL(trimmed);
    return parsed.origin;
  } catch {
    return '';
  }
}

function sanitizeCspPathSource(raw: string): string {
  const trimmed = raw.trim().replace(/[;\r\n\s]+/g, '');
  try {
    const parsed = new URL(trimmed);
    if (!trimmed.endsWith('/')) return '';
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '';
  }
}

function formatFrameAncestorsDirective(origins: string | readonly string[]): string {
  const list = typeof origins === 'string' ? [origins] : origins;
  const clean: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const origin = sanitizeCspOrigin(raw);
    if (origin && !seen.has(origin)) {
      seen.add(origin);
      clean.push(origin);
    }
  }
  return clean.length > 0 ? ` frame-ancestors ${clean.join(' ')};` : '';
}

/**
 * CSP for the primary app bundle origin. `'self'` resolves to the isolated per-bundle origin
 * (iframe carries `allow-same-origin`), so relative ESM/fetch/WASM/assets work while external
 * network access stays blocked. `frame-ancestors` only permits the configured Ailora origin(s).
 */
export function buildPrimaryBundleCsp(mainOrigin: string | readonly string[]): string {
  const frameAncestors = formatFrameAncestorsDirective(mainOrigin);
  return [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ]
    .join('; ')
    .concat(';')
    .concat(frameAncestors);
}

/**
 * CSP for the opaque-origin fallback. `'self'` is opaque, so the bundle's tokenized path is
 * named explicitly as the only allowed source. The path is token-scoped (>=128-bit capability
 * token, never used for /api auth), and Probe B verifies path-scoped CSP blocks /api/... and
 * non-entry prefixes.
 */
export function buildOpaqueBundleCsp(
  bundlePathSource: string,
  mainOrigin: string | readonly string[],
): string {
  const source = sanitizeCspPathSource(bundlePathSource);
  if (!source) {
    throw new Error('Opaque bundle CSP requires a valid tokenized bundle path source');
  }
  const frameAncestors = formatFrameAncestorsDirective(mainOrigin);
  return [
    // CSP sandbox applies even when the tokenized fallback URL is opened as a top-level
    // document, preserving an opaque origin without relying on the iframe sandbox attribute.
    'sandbox allow-scripts',
    "default-src 'none'",
    `script-src ${source} 'wasm-unsafe-eval'`,
    `worker-src blob: ${source}`,
    `style-src ${source} 'unsafe-inline'`,
    `img-src ${source} data: blob:`,
    `font-src ${source} data:`,
    `media-src ${source} blob:`,
    `connect-src ${source}`,
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ]
    .join('; ')
    .concat(';')
    .concat(frameAncestors);
}
