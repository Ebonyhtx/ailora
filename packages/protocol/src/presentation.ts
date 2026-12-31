import { z } from 'zod';
import {
  EmailSetupPrefillSchema,
  InteractionQuestionSchema,
  PresentMediaBlockSchema,
  SetupExternalAgentIdSchema,
} from './content.js';
import { ToolAppIconSpecSchema } from './manifests.js';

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

/** ADR-0123 Stage 0.2: Unified main-only `present` tool kinds (replaces `present_media`, `present_question`, `present_setup_card`). */
export const PRESENT_KINDS = ['media', 'question', 'setup'] as const;
export const PresentKindSchema = z.enum(PRESENT_KINDS);
export type PresentKind = z.infer<typeof PresentKindSchema>;

const PresentQuickOptionSchema = z
  .object({
    id: z.string().min(1).max(80),
    label: z.string().min(1).max(160),
    meta: z.string().max(200).optional(),
  })
  .strict();

const DELIVERABLE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;

/**
 * ADR-0123 Stage 0.2: Unified main-only `present` tool input schema consolidating
 * `present_media` (`kind: 'media'`, preserving declarative v1.1 widgets per ADR-0080),
 * `present_question` (`kind: 'question'`, `SlipShell` question cards), and
 * `present_setup_card` (`kind: 'setup'`, zero-secret setup cards per ADR-0103;
 * `origin_channel === 'inbound_email'` strictly blocks `kind: 'setup'`).
 */
export const PresentInputSchema = z
  .object({
    kind: PresentKindSchema,
    title: z.string().optional(),
    // kind === 'media'
    blocks: z.array(PresentMediaBlockSchema).optional(),
    library_item_ids: z.array(z.string()).optional(),
    asset_ids: z.array(z.string()).optional(),
    asset_paths: z.array(z.string()).optional(),
    // kind === 'question'
    card_kind: z.enum(['question', 'form', 'theme']).optional(),
    questions: z.array(z.record(z.unknown())).optional(),
    prompt: z.string().optional(),
    options: z.array(z.record(z.unknown())).optional(),
    // kind === 'setup'
    setup_kind: z.enum(['email_setup', 'external_agent_setup']).optional(),
    note: z.string().optional(),
    email_prefill: z.record(z.unknown()).optional(),
    agent_id: SetupExternalAgentIdSchema.optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const trimmedTitle = val.title?.trim();
    if (val.title !== undefined && (!trimmedTitle || trimmedTitle.length > 160)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['title'],
        message: 'title must be 1-160 non-empty chars',
      });
    }

    if (val.kind === 'media') {
      if (!val.blocks && !val.library_item_ids && !val.asset_ids && !val.asset_paths) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['blocks'],
          message:
            'present(kind="media") requires at least one of blocks, library_item_ids, asset_ids, or asset_paths',
        });
      }
      if (val.blocks && (val.blocks.length < 1 || val.blocks.length > 12)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['blocks'],
          message: 'blocks 1-12 items',
        });
      }
      if (
        val.library_item_ids &&
        (val.library_item_ids.length < 1 ||
          val.library_item_ids.length > 12 ||
          val.library_item_ids.some((id) => id.length < 1 || id.length > 128))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['library_item_ids'],
          message: 'library_item_ids 1-12 items (1-128 chars)',
        });
      }
      if (
        val.asset_ids &&
        (val.asset_ids.length < 1 ||
          val.asset_ids.length > 12 ||
          val.asset_ids.some((id) => id.length < 1 || id.length > 128))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['asset_ids'],
          message: 'asset_ids 1-12 items (1-128 chars)',
        });
      }
      if (
        val.asset_paths &&
        (val.asset_paths.length < 1 ||
          val.asset_paths.length > 12 ||
          val.asset_paths.some((p) => p.length < 1 || p.length > 300))
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['asset_paths'],
          message: 'asset_paths 1-12 items (1-300 chars)',
        });
      }
      if (
        val.card_kind !== undefined ||
        val.questions !== undefined ||
        val.prompt !== undefined ||
        val.options !== undefined ||
        val.setup_kind !== undefined ||
        val.note !== undefined ||
        val.email_prefill !== undefined ||
        val.agent_id !== undefined
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['kind'],
          message: 'question/setup fields are not allowed when kind is "media"',
        });
      }
      return;
    }

    if (val.kind === 'question') {
      if (trimmedTitle && trimmedTitle.length > 120) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['title'],
          message: 'present(kind="question") title must be <= 120 chars',
        });
      }
      if (!val.questions && !val.prompt) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['questions'],
          message: 'present(kind="question") requires questions[] or prompt',
        });
      }
      if (val.questions !== undefined) {
        if (val.questions.length < 1 || val.questions.length > 4) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['questions'],
            message: 'questions must have 1-4 items',
          });
        }
        for (let i = 0; i < val.questions.length; i++) {
          const parsedQ = InteractionQuestionSchema.safeParse(val.questions[i]);
          if (!parsedQ.success) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['questions', i],
              message: parsedQ.error.issues[0]?.message ?? 'Invalid question item',
            });
          }
        }
      }
      if (val.prompt !== undefined && val.prompt.length > 300) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['prompt'],
          message: 'prompt max 300 chars',
        });
      }
      if (val.options !== undefined) {
        if (val.options.length > 12) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['options'],
            message: 'options max 12 items',
          });
        }
        for (let i = 0; i < val.options.length; i++) {
          const parsedOpt = PresentQuickOptionSchema.safeParse(val.options[i]);
          if (!parsedOpt.success) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['options', i],
              message: parsedOpt.error.issues[0]?.message ?? 'Invalid option item',
            });
          }
        }
      }
      if (
        val.blocks !== undefined ||
        val.library_item_ids !== undefined ||
        val.asset_ids !== undefined ||
        val.asset_paths !== undefined ||
        val.setup_kind !== undefined ||
        val.note !== undefined ||
        val.email_prefill !== undefined ||
        val.agent_id !== undefined
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['kind'],
          message: 'media/setup fields are not allowed when kind is "question"',
        });
      }
      return;
    }

    // kind === 'setup'
    if (trimmedTitle && trimmedTitle.length > 120) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['title'],
        message: 'present(kind="setup") title must be <= 120 chars',
      });
    }
    if (val.note !== undefined && val.note.trim().length > 280) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['note'], message: 'note max 280 chars' });
    }
    if (!val.setup_kind) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['setup_kind'],
        message: 'setup_kind is required when kind is "setup"',
      });
    }
    if (
      val.blocks !== undefined ||
      val.library_item_ids !== undefined ||
      val.asset_ids !== undefined ||
      val.asset_paths !== undefined ||
      val.card_kind !== undefined ||
      val.questions !== undefined ||
      val.prompt !== undefined ||
      val.options !== undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['kind'],
        message: 'media/question fields are not allowed when kind is "setup"',
      });
    }
    if (val.setup_kind === 'email_setup' && val.agent_id !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['agent_id'],
        message: 'agent_id is only valid for external_agent_setup',
      });
    }
    if (val.setup_kind === 'external_agent_setup' && val.email_prefill !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['email_prefill'],
        message: 'email_prefill is only valid for email_setup',
      });
    }
    if (val.email_prefill !== undefined) {
      const parsedPrefill = EmailSetupPrefillSchema.safeParse(val.email_prefill);
      if (!parsedPrefill.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['email_prefill'],
          message:
            parsedPrefill.error.issues[0]?.message ??
            'email_prefill must contain only non-secret email setup fields',
        });
      } else if (
        val.setup_kind === 'email_setup' &&
        parsedPrefill.data.provider === 'smtp' &&
        parsedPrefill.data.inbound_enabled === true
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['email_prefill', 'inbound_enabled'],
          message: 'SMTP accounts do not support inbound webhook reception',
        });
      }
    }
  });
export type PresentInput = z.infer<typeof PresentInputSchema>;

/** ADR-0123 Stage 0.2: Unified explicit delivery boundary tool kinds (replaces `publish_to_collection` + `publish_board`). */
export const PUBLISH_KINDS = ['file', 'app'] as const;
export const PublishKindSchema = z.enum(PUBLISH_KINDS);
export type PublishKind = z.infer<typeof PublishKindSchema>;

/**
 * ADR-0123 Stage 0.2: Unified explicit delivery boundary tool input schema consolidating
 * `publish_to_collection` (`kind: 'file'`, preserving `deliverable-filter.ts`) and
 * `publish_board` (`kind: 'app'`, preserving `micro_card` static CSP/syntax checks via
 * `html_path` and `app_bundle` CAS + `verifyBundle` via `bundle_dir`).
 */
export const PublishInputSchema = z
  .object({
    kind: PublishKindSchema,
    path: z.string().optional(),
    html_path: z.string().optional(),
    bundle_dir: z.string().optional(),
    title: z.string().optional(),
    summary: z.string().optional(),
    mime_type: z.string().optional(),
    deliverable_key: z.string().optional(),
    app_mode: z.enum(['static', 'interactive']).optional(),
    app_icon: z.record(z.unknown()).optional(),
    idempotency_key: z.string().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.path !== undefined && (val.path.length < 1 || val.path.length > 512)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['path'], message: 'path 1-512 chars' });
    }
    if (val.html_path !== undefined && (val.html_path.length < 1 || val.html_path.length > 512)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['html_path'],
        message: 'html_path 1-512 chars',
      });
    }
    if (
      val.bundle_dir !== undefined &&
      (val.bundle_dir.length < 1 || val.bundle_dir.length > 512)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['bundle_dir'],
        message: 'bundle_dir 1-512 chars',
      });
    }
    if (val.title !== undefined && (val.title.length < 1 || val.title.length > 160)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['title'], message: 'title 1-160 chars' });
    }
    if (val.summary !== undefined && val.summary.length > 300) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary'],
        message: 'summary max 300 chars',
      });
    }
    if (val.mime_type !== undefined && (val.mime_type.length < 3 || val.mime_type.length > 120)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mime_type'],
        message: 'mime_type 3-120 chars',
      });
    }
    if (val.deliverable_key !== undefined && !DELIVERABLE_KEY_RE.test(val.deliverable_key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['deliverable_key'],
        message: 'Invalid deliverable_key',
      });
    }
    if (val.app_icon !== undefined) {
      const parsedIcon = ToolAppIconSpecSchema.safeParse(val.app_icon);
      if (!parsedIcon.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['app_icon'],
          message: parsedIcon.error.issues[0]?.message ?? 'Invalid app_icon',
        });
      }
    }
    if (
      val.idempotency_key !== undefined &&
      (val.idempotency_key.length < 1 || val.idempotency_key.length > 128)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['idempotency_key'],
        message: 'idempotency_key 1-128 chars',
      });
    }

    if (val.kind === 'file') {
      if (!val.path) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['path'],
          message: 'path is required when kind is "file"',
        });
      }
      if (val.html_path !== undefined || val.bundle_dir !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['kind'],
          message: 'html_path and bundle_dir are only valid when kind is "app"',
        });
      }
      return;
    }

    // kind === 'app'
    if (val.path !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['path'],
        message: 'Use html_path or bundle_dir (not path) when kind is "app"',
      });
    }
    if (Number(Boolean(val.html_path)) + Number(Boolean(val.bundle_dir)) !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['html_path'],
        message:
          'publish(kind="app") requires exactly one of html_path (micro_card) or bundle_dir (app_bundle)',
      });
    }
    if (!val.title || val.title.length > 60) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['title'],
        message: 'publish(kind="app") requires title (1-60 chars)',
      });
    }
    if (val.summary === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['summary'],
        message: 'publish(kind="app") requires summary',
      });
    }
  });
export type PublishInput = z.infer<typeof PublishInputSchema>;
