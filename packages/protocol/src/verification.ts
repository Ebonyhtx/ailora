import { z } from 'zod';
import { CheckpointKindSchema } from './checkpoints.js';

/**
 * ADR-0041/ADR-0042 frozen verification constants, route mapping and structured handoff
 * contracts. Server routes are derived and validated from structured brief fields only; free
 * text claims can never downgrade a route.
 */

export const WORKER_FAILURE_RETRY_MAX = 1;
export const MAIN_SIMPLE_PRESENTATION_TIMEOUT_MS = 30_000;
export const MAIN_SIMPLE_PRESENTATION_MAX_OUTPUT_TOKENS = 300;
export const MAIN_ACCEPTANCE_TIMEOUT_MS = 60_000;
export const MAIN_ACCEPTANCE_MAX_OUTPUT_TOKENS = 600;
/** ADR-0122: Main-thread contextual presentation takeover budget (replaces 800-char sidecar cap). */
export const MAIN_PRESENTATION_TIMEOUT_MS = 60_000;
export const MAIN_PRESENTATION_MAX_OUTPUT_TOKENS = 4_096;
/** ADR-0122: Structured private internal findings cap carried inside SubagentHandoff for main. */
export const SUBAGENT_INTERNAL_FINDINGS_MAX_CHARS = 24_000;
export const WORKER_HEARTBEAT_INTERVAL_MS = 30_000;
export const WORKER_STALL_TIMEOUT_MS = 120_000;
export const PREVIOUS_ROUTE_MAPPING_VERSION = '2026-12-16.v1' as const;
export const PREVIOUS_ROUTE_MAPPING_VERSION_V2 = '2026-12-17.v1' as const;
export const ROUTE_MAPPING_VERSION = '2026-12-20.v1' as const;
export const ROUTE_MAPPING_VERSIONS = ['2026-12-16.v1', '2026-12-17.v1', '2026-12-20.v1'] as const;
export const CHECK_CATALOG_VERSION = '2026-12-17.v1' as const;
export const CARRIER_CHECK_CATALOG_VERSION = '2026-12-20.v1' as const;
export const DEFAULT_IMAGE_MAX_BYTES = 25 * 1024 * 1024;
export const DEFAULT_PDF_MAX_BYTES = 25 * 1024 * 1024;
export const DEFAULT_AUDIO_MAX_BYTES = 50 * 1024 * 1024;
export const DEFAULT_VIDEO_MAX_BYTES = 200 * 1024 * 1024;
export const MAX_BINARY_SIZE_LIMIT_BYTES = 1024 * 1024 * 1024;
export const MAX_IMAGE_DIMENSION = 100_000;
export const MAX_MEDIA_DURATION_MS = 30 * 24 * 60 * 60 * 1000;

/** Active ADR-0069 Phase 3 routes. Legacy route values below are read-only history. */
export const VERIFICATION_ROUTES = ['none', 'surface_only', 'independent_eval'] as const;
export type ActiveVerificationRoute = (typeof VERIFICATION_ROUTES)[number];

/** Historical route values kept so persisted rows/briefs remain readable; never written by new Runs. */
export const LEGACY_VERIFICATION_ROUTES = [
  'check_only',
  'check_plus_verifier',
  'external_commitment',
  'human_checkpoint',
] as const;

export const ALL_VERIFICATION_ROUTES = [
  ...VERIFICATION_ROUTES,
  ...LEGACY_VERIFICATION_ROUTES,
] as const;

export const VerificationRouteSchema = z.enum(ALL_VERIFICATION_ROUTES);
export type VerificationRoute = z.infer<typeof VerificationRouteSchema>;

export function isActiveVerificationRoute(value: string): value is ActiveVerificationRoute {
  return (VERIFICATION_ROUTES as readonly string[]).includes(value);
}

export function isLegacyVerificationRoute(value: string): boolean {
  return (LEGACY_VERIFICATION_ROUTES as readonly string[]).includes(value);
}

export const ROUTE_RULE_IDS = [
  'R-NONE-01',
  'R-SURFACE-01',
  'R-EVAL-01',
  'R-EVAL-EXT-01',
  'R-EVAL-FC-01',
  'R-EXT-01',
  'R-SIMPLE-01',
  'R-COMPLEX-01',
  'R-COMPLEX-02',
  'R-COMPLEX-FC-01',
  'R-HUMAN-01',
] as const;
export const RouteRuleIdSchema = z.enum(ROUTE_RULE_IDS);
export type RouteRuleId = z.infer<typeof RouteRuleIdSchema>;

export const ACTIVE_ROUTE_RULE_IDS = [
  'R-NONE-01',
  'R-SURFACE-01',
  'R-EVAL-01',
  'R-EVAL-EXT-01',
  'R-EVAL-FC-01',
] as const;

export const ROUTE_REASON_CODES = [
  'no_deliverable_no_external_commitment',
  'single_surface_only_artifact',
  'surface_only_multi_artifact',
  'verified_single_html_fast_track',
  'explicit_deep_verification',
  'single_allowlisted_artifact_all_criteria_mapped',
  'external_commitment',
  'semantic_criteria',
  'interactive_semantics',
  'user_intent_alignment',
  'multi_artifact',
  'cross_artifact_consistency',
  'external_fact_check',
  'dynamic_content',
  'artifact_kind_not_allowlisted',
  'missing_field',
  'unknown_artifact_kind',
  'incomplete_manifest',
  'unmapped_criterion',
  'human_judgment',
  'artifact_kind_not_verifiable',
  'declared_human_checkpoint',
] as const;
export const RouteReasonCodeSchema = z.enum(ROUTE_REASON_CODES);
export type RouteReasonCode = z.infer<typeof RouteReasonCodeSchema>;

/** Historical ADR-0042 check-only whitelist; static_html is intentionally excluded from Phase 3. */
export const CHECK_ONLY_ARTIFACT_KINDS = [
  'static_html',
  'markdown_document',
  'plain_text_document',
  'json_data',
  'csv_data',
] as const;
export type CheckOnlyArtifactKind = (typeof CHECK_ONLY_ARTIFACT_KINDS)[number];

/** ADR-0069 Phase 3: only single, non-executable text/Markdown/JSON/CSV deliverables qualify. */
export const SURFACE_ONLY_ARTIFACT_KINDS = [
  'markdown_document',
  'plain_text_document',
  'json_data',
  'csv_data',
] as const;
export type SurfaceOnlyArtifactKind = (typeof SURFACE_ONLY_ARTIFACT_KINDS)[number];

/** Human-only artifact kinds are always routed through a human checkpoint after the
 * deterministic floor (ADR-0051); they never qualify for check_only or pure verifier routes. */
export const HUMAN_ONLY_ARTIFACT_KINDS = [
  'image_png',
  'image_jpeg',
  'image_webp',
  'image_gif',
  'pdf_document',
  'audio_file',
  'video_file',
] as const;
export type HumanOnlyArtifactKind = (typeof HUMAN_ONLY_ARTIFACT_KINDS)[number];

/** Known artifact kinds outside the check-only whitelist route to R-COMPLEX-02/R-EVAL-01, not FC. */
export const KNOWN_EXTRA_ARTIFACT_KINDS = [
  'code_patch',
  'source_code',
  ...HUMAN_ONLY_ARTIFACT_KINDS,
] as const;
export const KNOWN_ARTIFACT_KINDS = [
  ...CHECK_ONLY_ARTIFACT_KINDS,
  ...KNOWN_EXTRA_ARTIFACT_KINDS,
] as const;
export const KnownArtifactKindSchema = z.enum(KNOWN_ARTIFACT_KINDS);
export type KnownArtifactKind = z.infer<typeof KnownArtifactKindSchema>;

export const ARTIFACT_FAMILIES = [
  'web_app',
  'document',
  'data_result',
  'image',
  'pdf',
  'media',
] as const;
export type ArtifactFamily = (typeof ARTIFACT_FAMILIES)[number];

export const HUMAN_CHECKPOINT_REASONS = [
  'declared_human_criteria',
  'human_only_artifact_kind',
  'declared_checkpoint',
  'external_commitment',
] as const;
export const HumanCheckpointReasonSchema = z.enum(HUMAN_CHECKPOINT_REASONS);
export type HumanCheckpointReason = z.infer<typeof HumanCheckpointReasonSchema>;

/** ADR-0069 Phase 3 Layer 0 carrier floor: closed, format-agnostic safety/preview checks. */
export const CARRIER_CHECK_IDS = [
  'carrier.file_readable',
  'carrier.path_safe',
  'carrier.size_within_profile',
  'carrier.magic_matches',
  'carrier.snapshot_frozen',
  'carrier.surface_compatible',
  'carrier.bundle_manifest_valid',
  'carrier.static_syntax_parse',
] as const;
export type CarrierCheckId = (typeof CARRIER_CHECK_IDS)[number];

export function isKnownCarrierCheckId(value: string): value is CarrierCheckId {
  return (CARRIER_CHECK_IDS as readonly string[]).includes(value);
}

export const CHECK_IDS_BY_FAMILY = {
  web_app: [
    'web.file_exists_readable',
    'web.size_within_limit',
    'web.syntax_parse',
    'web.static_self_contained_csp',
    'web.browser_render_smoke',
  ],
  document: [
    'doc.file_exists',
    'doc.non_empty',
    'doc.encoding_format_parseable',
    'doc.links_reachable',
  ],
  data_result: [
    'data.parse_ok',
    'data.schema_valid',
    'data.required_fields_types',
    'data.value_ranges_constraints',
  ],
  image: [
    'image.file_exists_readable',
    'image.size_within_limit',
    'image.signature_valid',
    'image.dimensions_parseable',
  ],
  pdf: [
    'pdf.file_exists_readable',
    'pdf.size_within_limit',
    'pdf.header_valid',
    'pdf.basic_structure',
  ],
  media: [
    'media.file_exists_readable',
    'media.size_within_limit',
    'media.magic_matches',
    'media.container_duration_parseable',
  ],
} as const;

export const DETERMINISTIC_CHECK_IDS = [
  ...CHECK_IDS_BY_FAMILY.web_app,
  ...CHECK_IDS_BY_FAMILY.document,
  ...CHECK_IDS_BY_FAMILY.data_result,
  ...CHECK_IDS_BY_FAMILY.image,
  ...CHECK_IDS_BY_FAMILY.pdf,
  ...CHECK_IDS_BY_FAMILY.media,
] as const;
export type DeterministicCheckId = (typeof DETERMINISTIC_CHECK_IDS)[number];

export const ARTIFACT_KIND_FAMILY: Readonly<Record<string, ArtifactFamily | null>> = Object.freeze({
  static_html: 'web_app',
  markdown_document: 'document',
  plain_text_document: 'document',
  json_data: 'data_result',
  csv_data: 'data_result',
  code_patch: null,
  source_code: null,
  image_png: 'image',
  image_jpeg: 'image',
  image_webp: 'image',
  image_gif: 'image',
  pdf_document: 'pdf',
  audio_file: 'media',
  video_file: 'media',
});

export const WARN_BROWSER_SMOKE_UNAVAILABLE = 'WARN_BROWSER_SMOKE_UNAVAILABLE' as const;

export function isKnownCheckId(value: string): value is DeterministicCheckId {
  return (DETERMINISTIC_CHECK_IDS as readonly string[]).includes(value);
}

export function isCheckOnlyArtifactKind(value: string): value is CheckOnlyArtifactKind {
  return (CHECK_ONLY_ARTIFACT_KINDS as readonly string[]).includes(value);
}

export function isSurfaceOnlyArtifactKind(value: string): value is SurfaceOnlyArtifactKind {
  return (SURFACE_ONLY_ARTIFACT_KINDS as readonly string[]).includes(value);
}

export function isKnownArtifactKind(value: string): value is KnownArtifactKind {
  return (KNOWN_ARTIFACT_KINDS as readonly string[]).includes(value);
}

export function isHumanOnlyArtifactKind(value: string): value is HumanOnlyArtifactKind {
  return (HUMAN_ONLY_ARTIFACT_KINDS as readonly string[]).includes(value);
}

export function artifactFamilyForKind(kind: string): ArtifactFamily | null {
  return ARTIFACT_KIND_FAMILY[kind] ?? null;
}

export function allowedCheckIdsForArtifactKind(kind: string): readonly DeterministicCheckId[] {
  const family = artifactFamilyForKind(kind);
  if (!family) return [];
  return CHECK_IDS_BY_FAMILY[family];
}

const SOURCE_CODE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|swift|c|cc|cpp|cxx|h|hpp|cs|rb|php|sh|bash|zsh|ps1|sql|ya?ml|toml|ini|cfg|css|scss|less|vue|svelte|astro|lua|r|scala|dart|zig|proto|graphql|gql)$/i;

const SOURCE_CODE_MIME_TYPES = new Set([
  'text/javascript',
  'application/javascript',
  'text/typescript',
  'text/x-python',
  'text/x-go',
  'text/x-rust',
  'text/x-c',
  'text/x-java-source',
  'text/css',
  'application/sql',
  'application/x-sh',
  'application/x-yaml',
  'text/yaml',
]);

/** Shared MIME/extension -> canonical artifact-kind inference used by observer and pipeline. */
export function inferArtifactKindFromMetadata(input: {
  readonly artifactKind?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly title?: string | undefined;
  readonly path?: string | undefined;
}): string {
  const declared = input.artifactKind?.trim();
  if (declared && isKnownArtifactKind(declared)) return declared;
  const mime = (input.mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const title = input.title ?? '';
  const path = input.path ?? '';
  const lowerArtifactKind = (input.artifactKind ?? '').toLowerCase();
  if (
    mime.includes('html') ||
    /\.x?html?$/i.test(title) ||
    /\.x?html?$/i.test(path) ||
    lowerArtifactKind === 'html_preview'
  ) {
    return 'static_html';
  }
  if (
    mime.includes('markdown') ||
    /\.(?:md|markdown)$/i.test(title) ||
    /\.(?:md|markdown)$/i.test(path) ||
    lowerArtifactKind === 'markdown'
  ) {
    return 'markdown_document';
  }
  if (mime.includes('json') || /\.json$/i.test(title) || /\.json$/i.test(path)) return 'json_data';
  if (mime.includes('csv') || /\.csv$/i.test(title) || /\.csv$/i.test(path)) return 'csv_data';
  if (mime === 'image/png' || /\.png$/i.test(title) || /\.png$/i.test(path)) return 'image_png';
  if (
    mime === 'image/jpeg' ||
    mime === 'image/jpg' ||
    /\.(?:jpe?g)$/i.test(title) ||
    /\.(?:jpe?g)$/i.test(path)
  ) {
    return 'image_jpeg';
  }
  if (mime === 'image/webp' || /\.webp$/i.test(title) || /\.webp$/i.test(path)) return 'image_webp';
  if (mime === 'image/gif' || /\.gif$/i.test(title) || /\.gif$/i.test(path)) return 'image_gif';
  if (mime === 'application/pdf' || /\.pdf$/i.test(title) || /\.pdf$/i.test(path)) {
    return 'pdf_document';
  }
  if (
    mime.startsWith('audio/') ||
    /\.(?:mp3|wav|ogg|flac|m4a|aac)$/i.test(title) ||
    /\.(?:mp3|wav|ogg|flac|m4a|aac)$/i.test(path)
  ) {
    return 'audio_file';
  }
  if (
    mime.startsWith('video/') ||
    /\.(?:mp4|webm|mov|ogv)$/i.test(title) ||
    /\.(?:mp4|webm|mov|ogv)$/i.test(path)
  ) {
    return 'video_file';
  }
  if (
    lowerArtifactKind === 'source_code' ||
    SOURCE_CODE_MIME_TYPES.has(mime) ||
    SOURCE_CODE_EXT_RE.test(title) ||
    SOURCE_CODE_EXT_RE.test(path)
  ) {
    return 'source_code';
  }
  if (mime.startsWith('text/') || /\.txt$/i.test(title) || /\.txt$/i.test(path)) {
    return 'plain_text_document';
  }
  if (
    lowerArtifactKind === 'code_diff' ||
    /\.(?:patch|diff)$/i.test(title) ||
    /\.(?:patch|diff)$/i.test(path)
  ) {
    return 'code_patch';
  }
  return 'unknown';
}

export const CheckStatusSchema = z.enum(['passed', 'failed', 'unavailable', 'not_applicable']);
export type CheckStatus = z.infer<typeof CheckStatusSchema>;

const CHECK_PARAM_FIELD_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'object',
  'null',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validates the closed parameter contract for deterministic checks whose predicate cannot be
 * decided without concrete params. Returns a human-readable reason or null when valid.
 */
export function validateCheckCriterionParams(checkId: string, params: unknown): string | null {
  if (params !== undefined && !isPlainObject(params)) {
    return `${checkId} params must be a plain object`;
  }
  const obj = (params ?? {}) as Record<string, unknown>;
  if (checkId === 'data.schema_valid') {
    const schema = obj['schema'];
    if (!isPlainObject(schema) || Object.keys(schema).length === 0) {
      return 'data.schema_valid requires non-empty object params.schema';
    }
    return null;
  }
  if (checkId === 'data.required_fields_types') {
    const requiredRaw = obj['required_fields'] ?? obj['required'];
    const required =
      Array.isArray(requiredRaw) &&
      requiredRaw.every((item) => typeof item === 'string' && item.trim())
        ? requiredRaw
        : [];
    const fields = obj['fields'];
    if (fields !== undefined) {
      if (!isPlainObject(fields) || Object.keys(fields).length === 0) {
        return 'data.required_fields_types params.fields must be a non-empty object';
      }
      for (const [field, spec] of Object.entries(fields)) {
        if (!field.trim()) return 'data.required_fields_types field name must be non-empty';
        const type =
          typeof spec === 'string'
            ? spec
            : isPlainObject(spec) && typeof spec['type'] === 'string'
              ? spec['type']
              : '';
        if (!CHECK_PARAM_FIELD_TYPES.has(type)) {
          return `data.required_fields_types field "${field}" has invalid type`;
        }
      }
    }
    const requiredFieldsObj = obj['required_fields'];
    const hasFieldsObj =
      isPlainObject(requiredFieldsObj) && Object.keys(requiredFieldsObj).length > 0;
    if (required.length === 0 && fields === undefined && !hasFieldsObj) {
      return 'data.required_fields_types requires required_fields or fields';
    }
    return null;
  }
  if (checkId === 'data.value_ranges_constraints') {
    let count = 0;
    const rawRanges = obj['value_ranges'] ?? obj['ranges'];
    if (rawRanges !== undefined) {
      if (!isPlainObject(rawRanges) || Object.keys(rawRanges).length === 0) {
        return 'data.value_ranges_constraints value_ranges must be a non-empty object';
      }
      for (const [field, spec] of Object.entries(rawRanges)) {
        if (!field.trim()) return 'data.value_ranges_constraints field must be non-empty';
        if (typeof spec === 'number') {
          if (!Number.isFinite(spec)) return `invalid range for ${field}`;
        } else if (Array.isArray(spec)) {
          if (
            spec.length !== 2 ||
            !spec.every((bound) => typeof bound === 'number' && Number.isFinite(bound))
          ) {
            return `invalid range for ${field}`;
          }
        } else if (isPlainObject(spec)) {
          const bounds = ['min', 'max', 'gt', 'lt', 'gte', 'lte'];
          if (!bounds.some((key) => typeof spec[key] === 'number' && Number.isFinite(spec[key]))) {
            return `invalid range for ${field}`;
          }
        } else {
          return `invalid range for ${field}`;
        }
        count += 1;
      }
    }
    const constraints = obj['constraints'];
    if (constraints !== undefined) {
      if (!Array.isArray(constraints) || constraints.length === 0) {
        return 'data.value_ranges_constraints constraints must be a non-empty array';
      }
      for (const item of constraints) {
        if (!isPlainObject(item) || typeof item['field'] !== 'string' || !item['field'].trim()) {
          return 'data.value_ranges_constraints constraint requires field';
        }
        const bounds = ['min', 'max', 'gt', 'lt', 'gte', 'lte'];
        if (!bounds.some((key) => typeof item[key] === 'number' && Number.isFinite(item[key]))) {
          return `invalid range for ${String(item['field'])}`;
        }
        count += 1;
      }
    }
    if (count === 0) {
      return 'data.value_ranges_constraints requires value_ranges or constraints';
    }
    return null;
  }
  const binarySizeChecks = new Set([
    'image.size_within_limit',
    'pdf.size_within_limit',
    'media.size_within_limit',
  ]);
  if (binarySizeChecks.has(checkId)) {
    const allowedKeys = new Set(['min_bytes', 'max_bytes']);
    for (const key of Object.keys(obj)) {
      if (!allowedKeys.has(key)) return `${checkId} does not accept param "${key}"`;
    }
    const min = obj['min_bytes'];
    const max = obj['max_bytes'];
    if (min !== undefined && (!Number.isInteger(min) || (min as number) < 0)) {
      return `${checkId} min_bytes must be a non-negative integer`;
    }
    if (
      max !== undefined &&
      (!Number.isInteger(max) ||
        (max as number) < 1 ||
        (max as number) > MAX_BINARY_SIZE_LIMIT_BYTES)
    ) {
      return `${checkId} max_bytes must be an integer between 1 and ${MAX_BINARY_SIZE_LIMIT_BYTES}`;
    }
    if (typeof min === 'number' && typeof max === 'number' && (min as number) > (max as number)) {
      return `${checkId} min_bytes cannot exceed max_bytes`;
    }
    return null;
  }
  if (checkId === 'image.dimensions_parseable') {
    const allowedKeys = new Set(['min_width', 'min_height', 'max_width', 'max_height']);
    for (const key of Object.keys(obj)) {
      if (!allowedKeys.has(key)) return `${checkId} does not accept param "${key}"`;
    }
    for (const key of allowedKeys) {
      const value = obj[key];
      if (value === undefined) continue;
      if (
        !Number.isInteger(value) ||
        (value as number) < 1 ||
        (value as number) > MAX_IMAGE_DIMENSION
      ) {
        return `${checkId} ${key} must be an integer between 1 and ${MAX_IMAGE_DIMENSION}`;
      }
    }
    const minWidth = obj['min_width'];
    const maxWidth = obj['max_width'];
    const minHeight = obj['min_height'];
    const maxHeight = obj['max_height'];
    if (typeof minWidth === 'number' && typeof maxWidth === 'number' && minWidth > maxWidth) {
      return `${checkId} min_width cannot exceed max_width`;
    }
    if (typeof minHeight === 'number' && typeof maxHeight === 'number' && minHeight > maxHeight) {
      return `${checkId} min_height cannot exceed max_height`;
    }
    return null;
  }
  if (checkId === 'media.container_duration_parseable') {
    const allowedKeys = new Set(['min_duration_ms', 'max_duration_ms']);
    for (const key of Object.keys(obj)) {
      if (!allowedKeys.has(key)) return `${checkId} does not accept param "${key}"`;
    }
    for (const key of allowedKeys) {
      const value = obj[key];
      if (value === undefined) continue;
      if (
        !Number.isInteger(value) ||
        (value as number) < 0 ||
        (value as number) > MAX_MEDIA_DURATION_MS
      ) {
        return `${checkId} ${key} must be an integer between 0 and ${MAX_MEDIA_DURATION_MS}`;
      }
    }
    const minDuration = obj['min_duration_ms'];
    const maxDuration = obj['max_duration_ms'];
    if (
      typeof minDuration === 'number' &&
      typeof maxDuration === 'number' &&
      minDuration > maxDuration
    ) {
      return `${checkId} min_duration_ms cannot exceed max_duration_ms`;
    }
    return null;
  }
  const noParamChecks = new Set([
    'image.file_exists_readable',
    'image.signature_valid',
    'pdf.file_exists_readable',
    'pdf.header_valid',
    'pdf.basic_structure',
    'media.file_exists_readable',
    'media.magic_matches',
  ]);
  if (noParamChecks.has(checkId)) {
    if (Object.keys(obj).length > 0) return `${checkId} does not accept params`;
    return null;
  }
  return null;
}

export const CheckCriterionSchema = z
  .object({
    check_id: z
      .string()
      .min(1)
      .max(80)
      .refine((value) => isKnownCheckId(value), {
        message: 'check_id must belong to the closed ADR-0042 deterministic check catalog',
      }),
    params: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const paramError = validateCheckCriterionParams(value.check_id, value.params);
    if (paramError) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['params'],
        message: paramError,
      });
    }
  });
export type CheckCriterion = z.infer<typeof CheckCriterionSchema>;

export const RouteBriefFlagsSchema = z
  .object({
    cross_artifact_consistency: z.boolean().optional(),
    external_fact_check: z.boolean().optional(),
    dynamic_content: z.boolean().optional(),
    interactive_semantics: z.boolean().optional(),
    user_intent_alignment: z.boolean().optional(),
  })
  .strict();
export type RouteBriefFlags = z.infer<typeof RouteBriefFlagsSchema>;

export const HumanCheckpointDeclarationSchema = z
  .object({
    id: z.string().min(1).max(80),
    kind: CheckpointKindSchema,
    title: z.string().min(1).max(120),
    prompt: z.string().min(1).max(1200).optional(),
    required: z.boolean().optional(),
  })
  .strict();
export type HumanCheckpointDeclaration = z.infer<typeof HumanCheckpointDeclarationSchema>;

export const VerifyDepthSchema = z.enum(['auto', 'deep']);
export type VerifyDepth = z.infer<typeof VerifyDepthSchema>;

/**
 * ADR-0122 explicit separation between conclusion-only research/analysis runs (answered directly
 * in main dialogue without publishing workspace scratch files into Collection) and explicit
 * deliverable-producing runs (files or interactive apps).
 */
export const DeliveryModeSchema = z.enum(['conclusion_only', 'deliverables']);
export type DeliveryMode = z.infer<typeof DeliveryModeSchema>;

/**
 * Structured brief persisted with a Run and passed to the server route derivation. Structured
 * criteria are deliberately loose here so malformed declared predicates reach route derivation
 * and map to R-COMPLEX-FC-01 (fail-closed) instead of being silently ignored.
 */
export const VerificationBriefSchema = z
  .object({
    delivery_mode: DeliveryModeSchema.optional(),
    deliverable_count: z.number().int().min(0).max(24).optional(),
    artifact_kind: z.string().max(64).optional(),
    artifact_kinds: z.array(z.string().max(64)).max(24).optional(),
    check_criteria: z.array(z.unknown()).max(24).optional(),
    external_commitment: z.boolean().optional(),
    verify_depth: VerifyDepthSchema.optional(),
    flags: RouteBriefFlagsSchema.optional(),
    style_notes: z.array(z.string().min(1).max(500)).max(12).optional(),
    human_judgment_criteria: z.array(z.string().min(1).max(500)).max(24).optional(),
    human_checkpoints: z.array(HumanCheckpointDeclarationSchema).max(8).optional(),
  })
  .strict();
export type VerificationBrief = z.infer<typeof VerificationBriefSchema>;

/**
 * Compact LLM-facing `steer_worker.verification_brief` schema (ADR-0089 / ADR-0116):
 * strict typed subset of `VerificationBriefSchema` omitting retired `check_criteria` and
 * delegation-time checkpoint/flag structures so main tool schemas stay within budget.
 */
export const SteerVerificationBriefSchema = z
  .object({
    delivery_mode: DeliveryModeSchema.optional(),
    deliverable_count: z.number().int().min(0).max(24).optional(),
    artifact_kind: z.string().max(64).optional(),
    artifact_kinds: z.array(z.string().max(64)).max(24).optional(),
    external_commitment: z.boolean().optional(),
    verify_depth: VerifyDepthSchema.optional(),
    style_notes: z.array(z.string().min(1).max(500)).max(12).optional(),
  })
  .strict();
export type SteerVerificationBrief = z.infer<typeof SteerVerificationBriefSchema>;

export const SteerBriefFieldsSchema = z.object({
  acceptance_criteria: z.array(z.string().min(1).max(500)).max(24).optional(),
  verification_brief: VerificationBriefSchema.optional(),
});
export type SteerBriefFields = z.infer<typeof SteerBriefFieldsSchema>;

export const RouteDecisionSchema = z
  .object({
    route: VerificationRouteSchema,
    matched_rule_id: RouteRuleIdSchema,
    artifact_kind: z.string().min(1).max(64).optional(),
    criterion_check_ids: z.array(
      z.string().refine((value) => isKnownCheckId(value), {
        message: 'criterion_check_ids must use closed ADR-0042 deterministic check ids',
      }),
    ),
    reason_codes: z.array(RouteReasonCodeSchema),
    mapping_version: z.enum(ROUTE_MAPPING_VERSIONS),
    human_checkpoint_required: z.boolean().default(false),
    human_checkpoint_reasons: z.array(HumanCheckpointReasonSchema).default([]),
  })
  .strict()
  .superRefine((val, ctx) => {
    const expectedRoute: Record<RouteRuleId, VerificationRoute> = {
      'R-NONE-01': 'none',
      'R-SURFACE-01': 'surface_only',
      'R-EVAL-01': 'independent_eval',
      'R-EVAL-EXT-01': 'independent_eval',
      'R-EVAL-FC-01': 'independent_eval',
      'R-EXT-01': 'external_commitment',
      'R-SIMPLE-01': 'check_only',
      'R-COMPLEX-01': 'check_plus_verifier',
      'R-COMPLEX-02': 'check_plus_verifier',
      'R-COMPLEX-FC-01': 'check_plus_verifier',
      'R-HUMAN-01': 'human_checkpoint',
    };
    if (expectedRoute[val.matched_rule_id] !== val.route) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['route'],
        message: `Route "${val.route}" is inconsistent with rule ${val.matched_rule_id}`,
      });
    }
    if (val.route === 'check_only' && val.criterion_check_ids.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['criterion_check_ids'],
        message: 'check_only routes require mapped criterion_check_ids',
      });
    }
    if (val.route === 'human_checkpoint' && !val.human_checkpoint_required) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['human_checkpoint_required'],
        message: 'human_checkpoint routes require human_checkpoint_required=true',
      });
    }
    if (val.matched_rule_id === 'R-EVAL-EXT-01') {
      if (!val.human_checkpoint_required) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['human_checkpoint_required'],
          message: 'R-EVAL-EXT-01 requires human_checkpoint_required=true',
        });
      }
      if (!val.human_checkpoint_reasons.includes('external_commitment')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['human_checkpoint_reasons'],
          message: 'R-EVAL-EXT-01 requires the external_commitment human gate reason',
        });
      }
    }
    if (val.human_checkpoint_required && val.human_checkpoint_reasons.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['human_checkpoint_reasons'],
        message: 'human_checkpoint_required requires at least one reason',
      });
    }
    if (!val.human_checkpoint_required && val.human_checkpoint_reasons.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['human_checkpoint_reasons'],
        message: 'human_checkpoint_reasons require human_checkpoint_required=true',
      });
    }
  });
export type RouteDecision = z.infer<typeof RouteDecisionSchema>;

export interface RouteBriefInput {
  readonly delivery_mode?: DeliveryMode | undefined;
  readonly deliverable_count?: number | undefined;
  readonly artifact_kind?: string | undefined;
  readonly artifact_kinds?: readonly (string | null | undefined)[] | undefined;
  readonly acceptance_criteria?: readonly string[] | undefined;
  readonly check_criteria?: readonly unknown[] | undefined;
  readonly external_commitment?: boolean | undefined;
  /** Host-verified signal: external actions already passed ApprovalGate prior to execution (ADR-0113). */
  readonly external_commitment_preapproved?: boolean | undefined;
  /** Explicit model escalation signal for Layer-2 independent verification (ADR-0113). */
  readonly verify_depth?: VerifyDepth | undefined;
  /** Host-verified signal: single-file static_html passed Layer-0 Chromium smoke check (ADR-0113). */
  readonly browser_smoke_verified?: boolean | undefined;
  /** Host-verified signal: deliverable is a multi-file app_bundle requiring Layer-2 verification. */
  readonly is_app_bundle?: boolean | undefined;
  readonly flags?: RouteBriefFlags | undefined;
  readonly style_notes?: readonly string[] | undefined;
  readonly human_judgment_criteria?: readonly string[] | undefined;
  readonly human_checkpoints?: readonly HumanCheckpointDeclaration[] | undefined;
}

function validateStructuredCriteria(
  raw: readonly unknown[],
  artifactKindForFamily: string,
): { readonly ids: DeterministicCheckId[]; readonly invalid: boolean } {
  const ids: DeterministicCheckId[] = [];
  let invalid = false;
  const allowed = artifactKindForFamily
    ? allowedCheckIdsForArtifactKind(artifactKindForFamily)
    : null;
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalid = true;
      continue;
    }
    const obj = item as Record<string, unknown>;
    const checkId = typeof obj['check_id'] === 'string' ? obj['check_id'].trim() : '';
    const params = obj['params'];
    if (
      !checkId ||
      !isKnownCheckId(checkId) ||
      (params !== undefined &&
        (params === null || typeof params !== 'object' || Array.isArray(params))) ||
      validateCheckCriterionParams(checkId, params) !== null
    ) {
      invalid = true;
      continue;
    }
    // A known artifact kind without a deterministic check family (e.g. code_patch) permits no
    // structured checks; fail closed instead of treating an empty allowlist as unrestricted.
    if (allowed !== null && !allowed.includes(checkId as DeterministicCheckId)) {
      invalid = true;
      continue;
    }
    ids.push(checkId as DeterministicCheckId);
  }
  return { ids, invalid };
}

function humanReasonCodes(reasons: readonly HumanCheckpointReason[]): RouteReasonCode[] {
  const out: RouteReasonCode[] = [];
  for (const reason of reasons) {
    const code: RouteReasonCode =
      reason === 'declared_human_criteria'
        ? 'human_judgment'
        : reason === 'human_only_artifact_kind'
          ? 'artifact_kind_not_verifiable'
          : reason === 'external_commitment'
            ? 'external_commitment'
            : 'declared_human_checkpoint';
    if (!out.includes(code)) out.push(code);
  }
  return out;
}

function uniqueCodes<T extends string>(items: readonly T[]): T[] {
  const out: T[] = [];
  for (const item of items) {
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

const EMPTY_HUMAN_ROUTE = {
  human_checkpoint_required: false,
  human_checkpoint_reasons: [] as HumanCheckpointReason[],
} as const;

/**
 * ADR-0069 Phase 3 route derivation (mapping 2026-12-20.v1):
 * EXT → NONE → SURFACE_ONLY → FC → EVAL.
 * Routes are derived only from structured brief fields and artifact kinds; free text can never
 * downgrade a route. Human gates are orthogonal and persisted in the existing route_human_* columns.
 */
export function deriveRouteDecision(input: RouteBriefInput): RouteDecision {
  const acceptanceText = (input.acceptance_criteria ?? [])
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const humanCriteria = (input.human_judgment_criteria ?? [])
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const declaredCheckpoints = (input.human_checkpoints ?? []).filter(
    (cp): cp is HumanCheckpointDeclaration =>
      Boolean(
        cp &&
        typeof cp === 'object' &&
        typeof cp.id === 'string' &&
        cp.id.trim().length > 0 &&
        typeof cp.title === 'string' &&
        cp.title.trim().length > 0,
      ),
  );
  const requiredCheckpoints = declaredCheckpoints.filter((cp) => cp.required !== false);
  const rawCriteria = input.check_criteria ?? [];
  const declaredCount = input.deliverable_count;
  const kindsRaw =
    input.artifact_kinds && input.artifact_kinds.length > 0
      ? input.artifact_kinds.map((kind) => (typeof kind === 'string' ? kind.trim() : ''))
      : input.artifact_kind && input.artifact_kind.trim()
        ? [input.artifact_kind.trim()]
        : [];
  const count = declaredCount ?? (kindsRaw.length > 0 ? kindsRaw.length : 0);
  const singleKind = count === 1 && kindsRaw.length === 1 && kindsRaw[0] ? kindsRaw[0] : undefined;
  const base = { mapping_version: ROUTE_MAPPING_VERSION } as const;

  const anyHumanOnlyKind = kindsRaw.some((kind) => isHumanOnlyArtifactKind(kind));
  const unapprovedExternalCommitment =
    input.external_commitment === true && input.external_commitment_preapproved !== true;
  const hasBlockingHumanGate =
    requiredCheckpoints.length > 0 || anyHumanOnlyKind || unapprovedExternalCommitment;
  const humanReasons: HumanCheckpointReason[] = [];
  if (hasBlockingHumanGate && humanCriteria.length > 0) {
    humanReasons.push('declared_human_criteria');
  }
  if (requiredCheckpoints.length > 0) humanReasons.push('declared_checkpoint');
  if (anyHumanOnlyKind) humanReasons.push('human_only_artifact_kind');
  if (unapprovedExternalCommitment) humanReasons.push('external_commitment');
  const uniqueHumanReasons = uniqueCodes(humanReasons);
  const humanRouteFields =
    uniqueHumanReasons.length > 0
      ? {
          human_checkpoint_required: true,
          human_checkpoint_reasons: uniqueHumanReasons,
        }
      : EMPTY_HUMAN_ROUTE;
  const humanRouteCodes = humanReasonCodes(uniqueHumanReasons);

  if (unapprovedExternalCommitment) {
    return {
      ...base,
      route: 'independent_eval',
      matched_rule_id: 'R-EVAL-EXT-01',
      ...(singleKind ? { artifact_kind: singleKind } : {}),
      criterion_check_ids: validateStructuredCriteria(rawCriteria, '').ids,
      reason_codes: uniqueCodes<RouteReasonCode>(['external_commitment', ...humanRouteCodes]),
      human_checkpoint_required: true,
      human_checkpoint_reasons: uniqueHumanReasons,
    };
  }

  if (count <= 0) {
    if (
      kindsRaw.length > 0 ||
      rawCriteria.length > 0 ||
      uniqueHumanReasons.length > 0 ||
      input.verify_depth === 'deep'
    ) {
      return {
        ...base,
        route: 'independent_eval',
        matched_rule_id: 'R-EVAL-FC-01',
        criterion_check_ids: validateStructuredCriteria(rawCriteria, '').ids,
        reason_codes: uniqueCodes<RouteReasonCode>([
          ...(input.verify_depth === 'deep' ? (['explicit_deep_verification'] as const) : []),
          'incomplete_manifest',
          ...humanRouteCodes,
        ]),
        ...humanRouteFields,
      };
    }
    return {
      ...base,
      route: 'none',
      matched_rule_id: 'R-NONE-01',
      criterion_check_ids: [],
      reason_codes: ['no_deliverable_no_external_commitment'],
      ...EMPTY_HUMAN_ROUTE,
    };
  }

  const flags = input.flags ?? {};
  const criteria = validateStructuredCriteria(rawCriteria, singleKind ?? '');
  const deepRequested = input.verify_depth === 'deep';
  const flagsComplex =
    flags.cross_artifact_consistency === true ||
    flags.external_fact_check === true ||
    flags.dynamic_content === true ||
    flags.user_intent_alignment === true;

  // ADR-0113 Zero-List Layer-1 Main Fast-Track:
  // 1) Single or homogeneous text/Markdown/JSON/CSV deliverables stay `surface_only` even when
  //    human-readable `acceptance_criteria` are attached, unless explicit `verify_depth: "deep"`,
  //    complex flags, or structured `check_criteria` require Layer-2 evaluation.
  const surfaceDocCandidate =
    !deepRequested &&
    input.is_app_bundle !== true &&
    count >= 1 &&
    kindsRaw.length === count &&
    new Set(kindsRaw).size === 1 &&
    kindsRaw.every((kind) => isSurfaceOnlyArtifactKind(kind)) &&
    rawCriteria.length === 0 &&
    !flagsComplex &&
    flags.interactive_semantics !== true;
  if (surfaceDocCandidate) {
    return {
      ...base,
      route: 'surface_only',
      matched_rule_id: 'R-SURFACE-01',
      ...(singleKind ? { artifact_kind: singleKind } : {}),
      criterion_check_ids: [],
      reason_codes: uniqueCodes<RouteReasonCode>([
        count === 1 ? 'single_surface_only_artifact' : 'surface_only_multi_artifact',
        ...humanRouteCodes,
      ]),
      ...humanRouteFields,
    };
  }

  // 2) Single-file `static_html` micro-app with a host-minted Layer-0 Chromium smoke receipt
  //    (`browser_smoke_verified === true`, not `app_bundle`) stays on Layer-1 fast-track unless
  //    `verify_depth === 'deep'` or complex cross-artifact/external-fact flags are declared.
  const verifiedSingleHtmlCandidate =
    !deepRequested &&
    input.is_app_bundle !== true &&
    input.browser_smoke_verified === true &&
    count === 1 &&
    singleKind === 'static_html' &&
    rawCriteria.length === 0 &&
    flags.cross_artifact_consistency !== true &&
    flags.external_fact_check !== true;
  if (verifiedSingleHtmlCandidate) {
    return {
      ...base,
      route: 'surface_only',
      matched_rule_id: 'R-SURFACE-01',
      artifact_kind: 'static_html',
      criterion_check_ids: [],
      reason_codes: uniqueCodes<RouteReasonCode>([
        'verified_single_html_fast_track',
        ...humanRouteCodes,
      ]),
      ...humanRouteFields,
    };
  }

  let fcReason: RouteReasonCode | null = null;
  if (kindsRaw.length !== count || kindsRaw.some((kind) => !kind)) {
    fcReason = kindsRaw.length === 0 ? 'missing_field' : 'incomplete_manifest';
  } else if (kindsRaw.some((kind) => !isKnownArtifactKind(kind))) {
    fcReason = 'unknown_artifact_kind';
  } else if (criteria.invalid || criteria.ids.length !== rawCriteria.length) {
    fcReason = 'unmapped_criterion';
  }
  if (fcReason) {
    return {
      ...base,
      route: 'independent_eval',
      matched_rule_id: 'R-EVAL-FC-01',
      ...(singleKind ? { artifact_kind: singleKind } : {}),
      criterion_check_ids: criteria.ids,
      reason_codes: uniqueCodes<RouteReasonCode>([fcReason, ...humanRouteCodes]),
      ...humanRouteFields,
    };
  }

  const evalReasons: RouteReasonCode[] = [];
  if (deepRequested) evalReasons.push('explicit_deep_verification');
  if (count > 1) evalReasons.push('multi_artifact');
  if (flags.cross_artifact_consistency === true) evalReasons.push('cross_artifact_consistency');
  if (flags.external_fact_check === true) evalReasons.push('external_fact_check');
  if (flags.dynamic_content === true) evalReasons.push('dynamic_content');
  if (flags.interactive_semantics === true) evalReasons.push('interactive_semantics');
  if (flags.user_intent_alignment === true) evalReasons.push('user_intent_alignment');
  if (kindsRaw.some((kind) => isKnownArtifactKind(kind) && !isSurfaceOnlyArtifactKind(kind))) {
    evalReasons.push('artifact_kind_not_allowlisted');
  }
  if (acceptanceText.length > 0 || rawCriteria.length > 0) evalReasons.push('semantic_criteria');
  if (evalReasons.length === 0) evalReasons.push('semantic_criteria');
  return {
    ...base,
    route: 'independent_eval',
    matched_rule_id: 'R-EVAL-01',
    ...(singleKind ? { artifact_kind: singleKind } : {}),
    criterion_check_ids: criteria.ids,
    reason_codes: uniqueCodes<RouteReasonCode>([...evalReasons, ...humanRouteCodes]),
    ...humanRouteFields,
  };
}

export function buildVerificationBrief(input: {
  readonly deliveryMode?: DeliveryMode | undefined;
  readonly deliverableCount: number;
  readonly artifactKind?: string | undefined;
  readonly artifactKinds?: readonly string[] | undefined;
  readonly checkCriteria?: readonly unknown[] | undefined;
  readonly externalCommitment?: boolean | undefined;
  readonly verifyDepth?: VerifyDepth | undefined;
  readonly flags?: RouteBriefFlags | undefined;
  readonly styleNotes?: readonly string[] | undefined;
  readonly humanJudgmentCriteria?: readonly string[] | undefined;
  readonly humanCheckpoints?: readonly HumanCheckpointDeclaration[] | undefined;
}): VerificationBrief {
  const brief: Record<string, unknown> = { deliverable_count: input.deliverableCount };
  if (input.deliveryMode !== undefined) {
    brief['delivery_mode'] = input.deliveryMode;
  }
  if (input.artifactKind !== undefined && input.artifactKind.trim()) {
    brief['artifact_kind'] = input.artifactKind.trim();
  }
  if (input.artifactKinds !== undefined) {
    brief['artifact_kinds'] = [...input.artifactKinds];
  }
  if (input.checkCriteria !== undefined) {
    brief['check_criteria'] = [...input.checkCriteria];
  }
  if (input.externalCommitment !== undefined) {
    brief['external_commitment'] = input.externalCommitment;
  }
  if (input.verifyDepth !== undefined) {
    brief['verify_depth'] = input.verifyDepth;
  }
  if (input.flags !== undefined) {
    brief['flags'] = input.flags;
  }
  if (input.styleNotes !== undefined) {
    brief['style_notes'] = [...input.styleNotes];
  }
  if (input.humanJudgmentCriteria !== undefined) {
    brief['human_judgment_criteria'] = [...input.humanJudgmentCriteria];
  }
  if (input.humanCheckpoints !== undefined) {
    brief['human_checkpoints'] = [...input.humanCheckpoints];
  }
  return VerificationBriefSchema.parse(brief);
}

/** Picks the stricter of two routes; used when re-validating persisted briefs/routes. */
export function stricterVerificationRoute(
  left: VerificationRoute,
  right: VerificationRoute,
): VerificationRoute {
  const rank: Record<VerificationRoute, number> = {
    none: 0,
    surface_only: 1,
    check_only: 1,
    independent_eval: 2,
    check_plus_verifier: 2,
    human_checkpoint: 3,
    external_commitment: 4,
  };
  return rank[right] > rank[left] ? right : left;
}

export const AcceptanceStateSchema = z.enum([
  'verified_pass',
  'surface_only_unverified',
  'failed',
  'env_unavailable',
]);
export type AcceptanceState = z.infer<typeof AcceptanceStateSchema>;

/** Historical acceptance_status values are read-only and never written by new acceptance flows. */
export const LEGACY_ACCEPTANCE_STATES = ['unknown', 'passed', 'not_applicable'] as const;

export const FailureClassSchema = z.enum([
  'deliverable_defect',
  'missing_artifact',
  'worker_failed',
  'needs_user_decision',
  'approval_required',
  'verifier_unavailable',
  'billing_quota',
  'transient_provider',
  'env_unavailable',
  'oscillation_detected',
  'budget_checkpoint',
  'infra_error',
  'evaluator_unavailable',
  'human_changes_requested',
]);
export type FailureClass = z.infer<typeof FailureClassSchema>;

export const AcceptanceActionSchema = z.enum([
  'deliver',
  'repair',
  'retry',
  'degrade',
  'ask_user',
  'pause_billing',
  'report_verifier_unavailable',
  'report_env_unavailable',
  'pause_budget',
  'human_changes_requested',
]);
export type AcceptanceAction = z.infer<typeof AcceptanceActionSchema>;

export const ACCEPTANCE_SAFE_SUMMARY_KEYS = [
  'delivered',
  'delivered_interactive_app',
  'delivered_with_warning',
  'repaired_delivered',
  'degraded_delivered',
  'delivery_failed',
  'verifier_unavailable',
  'billing_pause',
  'needs_user_decision',
  'approval_required',
  'reminder_delivered',
  'surface_only_unverified',
  'env_unavailable',
  'human_changes_requested',
  'budget_checkpoint',
] as const;
export type AcceptanceSafeSummaryKey = (typeof ACCEPTANCE_SAFE_SUMMARY_KEYS)[number];

export const AcceptanceEvidenceSchema = z
  .object({
    check_id: z.string().min(1).max(80),
    kind: z.enum(['deterministic', 'sandbox', 'browser', 'static', 'verifier', 'human']),
    status: CheckStatusSchema,
    summary_ref: z.string().min(1).max(400),
    evidence_ref: z.string().min(1).max(400).optional(),
    warning_code: z.string().min(1).max(120).optional(),
  })
  .strict()
  .superRefine((evidence, ctx) => {
    const known = isKnownCheckId(evidence.check_id);
    const carrier = isKnownCarrierCheckId(evidence.check_id);
    if (evidence.kind === 'deterministic' && !known && !carrier) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['check_id'],
        message: 'deterministic evidence must use a closed carrier check id',
      });
    } else if (evidence.kind === 'verifier') {
      if (evidence.check_id !== 'verifier.semantic_review') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['check_id'],
          message: 'verifier evidence must use verifier.semantic_review',
        });
      }
    } else if (evidence.kind === 'human') {
      if (evidence.check_id !== 'human.checkpoint') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['check_id'],
          message: 'human evidence must use human.checkpoint',
        });
      }
    } else if (evidence.kind === 'sandbox') {
      if (!/^sandbox\.[a-zA-Z0-9_.-]{1,60}$/.test(evidence.check_id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['check_id'],
          message: 'sandbox evidence must use sandbox.<name>',
        });
      }
    } else if ((evidence.kind === 'browser' || evidence.kind === 'static') && !known) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['check_id'],
        message: 'browser/static evidence must use a closed ADR-0042 check id',
      });
    }
  });
export type AcceptanceEvidence = z.infer<typeof AcceptanceEvidenceSchema>;

export const HandoffArtifactSchema = z
  .object({
    artifact_id: z.string().min(1).max(120),
    title: z.string().min(1).max(240),
    kind: z.string().min(1).max(80),
    library_item_id: z.string().min(1).max(120).optional(),
    board_id: z.string().min(1).max(120).optional(),
    path_ref: z.string().min(1).max(500).optional(),
    mime_type: z.string().min(1).max(160).optional(),
    sha256: z.string().min(1).max(128).optional(),
    bytes: z.number().int().nonnegative().optional(),
  })
  .strict();
export type HandoffArtifact = z.infer<typeof HandoffArtifactSchema>;

export const HandoffFailureSchema = z
  .object({
    failure_class: FailureClassSchema,
    internal_code: z.string().min(1).max(120).optional(),
    user_safe_summary_key: z.enum(ACCEPTANCE_SAFE_SUMMARY_KEYS),
    retryable: z.boolean(),
    next_action_hint: z
      .enum(['repair', 'retry', 'degrade', 'ask_user', 'pause_for_billing'])
      .optional(),
  })
  .strict();
export type HandoffFailure = z.infer<typeof HandoffFailureSchema>;

export const SubagentHandoffSchema = z
  .object({
    handoff_id: z.string().min(1).max(120),
    run_id: z.string().min(1).max(120),
    parent_run_id: z.string().min(1).max(120).optional(),
    role: z
      .enum(['worker', 'coordinator'])
      .transform((role) => (role === 'coordinator' ? 'worker' : role)),
    status: z.enum(['completed', 'failed', 'blocked_needs_user', 'partial']),
    brief: z
      .object({
        goal: z.string().min(1).max(4000),
        constraints: z.array(z.string().max(400)).max(24),
        expected_deliverables: z.array(z.string().max(240)).max(24),
        acceptance_criteria: z.array(z.string().max(500)).max(24),
        workspace_ref: z.string().min(1).max(500),
        verification_route: VerificationRouteSchema,
        trigger_reasons: z.array(RouteReasonCodeSchema),
        brief_version: z.number().int().min(1).max(100000).optional(),
      })
      .strict(),
    artifacts: z.array(HandoffArtifactSchema).max(64),
    acceptance_evidence: z.array(AcceptanceEvidenceSchema).max(64),
    failure: HandoffFailureSchema.optional(),
    unresolved: z.array(z.string().max(500)).max(32),
    retry: z
      .object({
        attempt: z.number().int().min(0).max(100000),
        max_attempts: z.number().int().min(0).max(100000),
        cost_usd: z.number().nonnegative(),
        idempotency_keys: z.array(z.string().max(160)).max(64),
      })
      .strict(),
    resume_state: z
      .object({
        completed_steps: z
          .array(
            z
              .object({
                step_id: z.string().min(1).max(120),
                summary: z.string().max(1000),
                evidence_ref: z.string().max(400).optional(),
              })
              .strict(),
          )
          .max(100),
        current_step: z.string().max(240).optional(),
        resume_token: z.string().max(240).optional(),
        artifacts_so_far: z.array(z.string().max(500)).max(64),
      })
      .strict(),
    verification_refs: z.array(z.string().max(120)).max(64).optional(),
    checkpoint_refs: z.array(z.string().max(120)).max(16).optional(),
    internal_report_ref: z.string().max(400).optional(),
    /** ADR-0122: Thorough evidence-backed private findings passed canonically from worker to main. */
    internal_findings: z.string().max(SUBAGENT_INTERNAL_FINDINGS_MAX_CHARS).optional(),
    /** ADR-0122: Conclusion-only vs explicit deliverables contract echoed on handoff. */
    delivery_mode: DeliveryModeSchema.optional(),
    presentation_context: z
      .object({
        title: z.string().min(1).max(240),
        deliverable_titles: z.array(z.string().max(240)).max(64),
        has_deliverables: z.boolean(),
        is_interactive_app: z.boolean(),
        user_safe_notes: z.array(z.string().max(400)).max(32),
      })
      .strict(),
  })
  .strict();
export type SubagentHandoff = z.infer<typeof SubagentHandoffSchema>;

export const VerificationVerdictSchema = z.enum(['pass', 'needs_fix', 'reject', 'unavailable']);
export type VerificationVerdict = z.infer<typeof VerificationVerdictSchema>;

export const VerificationDecisionSchema = z
  .object({
    verification_id: z.string().min(1).max(120),
    run_id: z.string().min(1).max(120),
    handoff_id: z.string().min(1).max(120),
    verdict: VerificationVerdictSchema,
    reasons: z.array(z.string().max(1000)).max(32),
    evidence_refs: z.array(z.string().max(400)).max(64),
    required_changes: z.array(z.string().max(1000)).max(32),
    checked_at: z.string().min(1),
    verifier_profile: z.string().min(1).max(120),
  })
  .strict();
export type VerificationDecision = z.infer<typeof VerificationDecisionSchema>;

export const AcceptanceDecisionSchema = z
  .object({
    decision_id: z.string().min(1).max(120),
    run_id: z.string().min(1).max(120),
    handoff_id: z.string().min(1).max(120),
    verification_id: z.string().min(1).max(120).optional(),
    action: AcceptanceActionSchema,
    safe_summary_key: z.enum(ACCEPTANCE_SAFE_SUMMARY_KEYS),
    attempt: z.number().int().min(0),
    cost_usd: z.number().nonnegative(),
    created_at: z.string().min(1),
  })
  .strict();
export type AcceptanceDecision = z.infer<typeof AcceptanceDecisionSchema>;

export const RouteMetricBreakdownSchema = z
  .object({
    runs: z.number().int().nonnegative(),
    avg_latency_ms: z.number().nonnegative().nullable(),
    cost_usd: z.number().nonnegative(),
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    cache_read_tokens: z.number().int().nonnegative(),
    main_input_tokens: z.number().int().nonnegative(),
    main_output_tokens: z.number().int().nonnegative(),
    verifier_input_tokens: z.number().int().nonnegative(),
    verifier_output_tokens: z.number().int().nonnegative(),
  })
  .strict();
export type RouteMetricBreakdown = z.infer<typeof RouteMetricBreakdownSchema>;

export const RouteMetricsSummarySchema = z
  .object({
    mapping_version: z.string(),
    total_runs: z.number().int().nonnegative(),
    by_route: z.record(z.string(), z.number().int().nonnegative()),
    by_rule: z.record(z.string(), z.number().int().nonnegative()),
    by_reason: z.record(z.string(), z.number().int().nonnegative()),
    fc_share: z.number().min(0).max(1),
    window_days: z.number().int().positive(),
    observed_from: z.string().nullable(),
    observed_until: z.string().nullable(),
    by_mapping_version: z.record(z.string(), z.number().int().nonnegative()),
    by_rule_by_version: z.record(z.string(), z.record(z.string(), z.number().int().nonnegative())),
    segments: z
      .object({
        simple: RouteMetricBreakdownSchema,
        complex: RouteMetricBreakdownSchema,
      })
      .strict(),
    by_route_metrics: z.record(z.string(), RouteMetricBreakdownSchema),
  })
  .strict();
export type RouteMetricsSummary = z.infer<typeof RouteMetricsSummarySchema>;
