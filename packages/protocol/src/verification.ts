import { z } from 'zod';

/**
 * ADR-0041/ADR-0042 frozen verification constants, route mapping and structured handoff
 * contracts. Server routes are derived and validated from structured brief fields only; free
 * text claims can never downgrade a route.
 */

export const MAX_AUTO_ACCEPTANCE_RETRIES = 2;
export const MAX_RETRY_COST_USD = 0.5;
export const WORKER_FAILURE_RETRY_MAX = 1;
export const VERIFIER_TIMEOUT_MS = 90_000;
export const VERIFIER_MAX_TOOL_CALLS = 12;
export const VERIFIER_MAX_OUTPUT_TOKENS = 1200;
export const MAIN_SIMPLE_PRESENTATION_TIMEOUT_MS = 30_000;
export const MAIN_SIMPLE_PRESENTATION_MAX_OUTPUT_TOKENS = 300;
export const MAIN_ACCEPTANCE_TIMEOUT_MS = 60_000;
export const MAIN_ACCEPTANCE_MAX_OUTPUT_TOKENS = 600;
export const WORKER_HEARTBEAT_INTERVAL_MS = 30_000;
export const WORKER_STALL_TIMEOUT_MS = 120_000;
export const ROUTE_MAPPING_VERSION = '2026-12-16.v1' as const;
export const CHECK_CATALOG_VERSION = '2026-12-16.v1' as const;

export const VERIFICATION_ROUTES = [
  'none',
  'check_only',
  'check_plus_verifier',
  'external_commitment',
] as const;

export const VerificationRouteSchema = z.enum(VERIFICATION_ROUTES);
export type VerificationRoute = z.infer<typeof VerificationRouteSchema>;

export const ROUTE_RULE_IDS = [
  'R-NONE-01',
  'R-EXT-01',
  'R-SIMPLE-01',
  'R-COMPLEX-01',
  'R-COMPLEX-02',
  'R-COMPLEX-FC-01',
] as const;
export const RouteRuleIdSchema = z.enum(ROUTE_RULE_IDS);
export type RouteRuleId = z.infer<typeof RouteRuleIdSchema>;

export const ROUTE_REASON_CODES = [
  'no_deliverable_no_external_commitment',
  'external_commitment',
  'single_allowlisted_artifact_all_criteria_mapped',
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
] as const;
export const RouteReasonCodeSchema = z.enum(ROUTE_REASON_CODES);
export type RouteReasonCode = z.infer<typeof RouteReasonCodeSchema>;

export const CHECK_ONLY_ARTIFACT_KINDS = [
  'static_html',
  'markdown_document',
  'plain_text_document',
  'json_data',
  'csv_data',
] as const;
export type CheckOnlyArtifactKind = (typeof CHECK_ONLY_ARTIFACT_KINDS)[number];

/** Known artifact kinds outside the check-only whitelist route to R-COMPLEX-02, not FC. */
export const KNOWN_EXTRA_ARTIFACT_KINDS = ['code_patch'] as const;
export const KNOWN_ARTIFACT_KINDS = [
  ...CHECK_ONLY_ARTIFACT_KINDS,
  ...KNOWN_EXTRA_ARTIFACT_KINDS,
] as const;

export const ARTIFACT_FAMILIES = ['web_app', 'document', 'data_result'] as const;
export type ArtifactFamily = (typeof ARTIFACT_FAMILIES)[number];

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
} as const;

export const DETERMINISTIC_CHECK_IDS = [
  ...CHECK_IDS_BY_FAMILY.web_app,
  ...CHECK_IDS_BY_FAMILY.document,
  ...CHECK_IDS_BY_FAMILY.data_result,
] as const;
export type DeterministicCheckId = (typeof DETERMINISTIC_CHECK_IDS)[number];

export const ARTIFACT_KIND_FAMILY: Readonly<Record<CheckOnlyArtifactKind, ArtifactFamily>> =
  Object.freeze({
    static_html: 'web_app',
    markdown_document: 'document',
    plain_text_document: 'document',
    json_data: 'data_result',
    csv_data: 'data_result',
  });

export const WARN_BROWSER_SMOKE_UNAVAILABLE = 'WARN_BROWSER_SMOKE_UNAVAILABLE' as const;

export function isKnownCheckId(value: string): value is DeterministicCheckId {
  return (DETERMINISTIC_CHECK_IDS as readonly string[]).includes(value);
}

export function isCheckOnlyArtifactKind(value: string): value is CheckOnlyArtifactKind {
  return (CHECK_ONLY_ARTIFACT_KINDS as readonly string[]).includes(value);
}

export function isKnownArtifactKind(value: string): boolean {
  return (KNOWN_ARTIFACT_KINDS as readonly string[]).includes(value);
}

export function artifactFamilyForKind(kind: string): ArtifactFamily | null {
  return isCheckOnlyArtifactKind(kind) ? ARTIFACT_KIND_FAMILY[kind] : null;
}

export function allowedCheckIdsForArtifactKind(kind: string): readonly DeterministicCheckId[] {
  const family = artifactFamilyForKind(kind);
  if (!family) return [];
  return CHECK_IDS_BY_FAMILY[family];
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

/**
 * Structured brief persisted with a Run and passed to the server route derivation. Structured
 * criteria are deliberately loose here so malformed declared predicates reach route derivation
 * and map to R-COMPLEX-FC-01 (fail-closed) instead of being silently ignored.
 */
export const VerificationBriefSchema = z
  .object({
    deliverable_count: z.number().int().min(0).max(24).optional(),
    artifact_kind: z.string().max(64).optional(),
    artifact_kinds: z.array(z.string().max(64)).max(24).optional(),
    check_criteria: z.array(z.unknown()).max(24).optional(),
    external_commitment: z.boolean().optional(),
    flags: RouteBriefFlagsSchema.optional(),
  })
  .strict();
export type VerificationBrief = z.infer<typeof VerificationBriefSchema>;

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
    mapping_version: z.literal(ROUTE_MAPPING_VERSION),
  })
  .strict()
  .superRefine((val, ctx) => {
    const expectedRoute: Record<RouteRuleId, VerificationRoute> = {
      'R-NONE-01': 'none',
      'R-EXT-01': 'external_commitment',
      'R-SIMPLE-01': 'check_only',
      'R-COMPLEX-01': 'check_plus_verifier',
      'R-COMPLEX-02': 'check_plus_verifier',
      'R-COMPLEX-FC-01': 'check_plus_verifier',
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
  });
export type RouteDecision = z.infer<typeof RouteDecisionSchema>;

export interface RouteBriefInput {
  readonly deliverable_count?: number | undefined;
  readonly artifact_kind?: string | undefined;
  readonly artifact_kinds?: readonly (string | null | undefined)[] | undefined;
  readonly acceptance_criteria?: readonly string[] | undefined;
  readonly check_criteria?: readonly unknown[] | undefined;
  readonly external_commitment?: boolean | undefined;
  readonly flags?: RouteBriefFlags | undefined;
}

function validateStructuredCriteria(
  raw: readonly unknown[],
  artifactKindForFamily: string,
): { readonly ids: DeterministicCheckId[]; readonly invalid: boolean } {
  const ids: DeterministicCheckId[] = [];
  let invalid = false;
  const family = artifactKindForFamily
    ? ARTIFACT_KIND_FAMILY[artifactKindForFamily as CheckOnlyArtifactKind]
    : undefined;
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
    if (family && allowed && !allowed.includes(checkId as DeterministicCheckId)) {
      invalid = true;
      continue;
    }
    ids.push(checkId as DeterministicCheckId);
  }
  return { ids, invalid };
}

/** Applies ADR-0041 §3 fixed precedence: EXT → NONE → SIMPLE → FC → COMPLEX-02 → COMPLEX-01. */
export function deriveRouteDecision(input: RouteBriefInput): RouteDecision {
  const acceptanceText = (input.acceptance_criteria ?? [])
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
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

  if (input.external_commitment === true) {
    return {
      ...base,
      route: 'external_commitment',
      matched_rule_id: 'R-EXT-01',
      ...(singleKind ? { artifact_kind: singleKind } : {}),
      criterion_check_ids: validateStructuredCriteria(rawCriteria, '').ids,
      reason_codes: ['external_commitment'],
    };
  }

  if (count <= 0) {
    if (kindsRaw.length > 0 || rawCriteria.length > 0) {
      return {
        ...base,
        route: 'check_plus_verifier',
        matched_rule_id: 'R-COMPLEX-FC-01',
        criterion_check_ids: validateStructuredCriteria(rawCriteria, '').ids,
        reason_codes: ['incomplete_manifest'],
      };
    }
    return {
      ...base,
      route: 'none',
      matched_rule_id: 'R-NONE-01',
      criterion_check_ids: [],
      reason_codes: ['no_deliverable_no_external_commitment'],
    };
  }

  const flags = input.flags ?? {};
  const criteria = validateStructuredCriteria(rawCriteria, singleKind ?? '');
  const criteriaComplete =
    rawCriteria.length > 0 && !criteria.invalid && criteria.ids.length === rawCriteria.length;
  const flagsComplex =
    flags.cross_artifact_consistency === true ||
    flags.external_fact_check === true ||
    flags.dynamic_content === true ||
    flags.interactive_semantics === true ||
    flags.user_intent_alignment === true;

  if (
    count === 1 &&
    acceptanceText.length === 0 &&
    singleKind &&
    isCheckOnlyArtifactKind(singleKind) &&
    criteriaComplete &&
    !flagsComplex
  ) {
    return {
      ...base,
      route: 'check_only',
      matched_rule_id: 'R-SIMPLE-01',
      artifact_kind: singleKind,
      criterion_check_ids: criteria.ids,
      reason_codes: ['single_allowlisted_artifact_all_criteria_mapped'],
    };
  }

  let fcReason: RouteReasonCode | null = null;
  if (kindsRaw.length !== count || kindsRaw.some((kind) => !kind)) {
    fcReason = kindsRaw.length === 0 ? 'missing_field' : 'incomplete_manifest';
  } else if (kindsRaw.some((kind) => !isKnownArtifactKind(kind))) {
    fcReason = 'unknown_artifact_kind';
  } else if (criteria.invalid || criteria.ids.length !== rawCriteria.length) {
    fcReason = 'unmapped_criterion';
  } else if (
    rawCriteria.length === 0 &&
    acceptanceText.length === 0 &&
    !flagsComplex &&
    count === 1 &&
    kindsRaw.length === 1 &&
    singleKind !== undefined &&
    isCheckOnlyArtifactKind(singleKind)
  ) {
    // A single allowlisted deliverable with no structured criteria and no complexity signal
    // cannot prove check_only; fail closed. Known non-whitelisted kinds / multi-artifact /
    // explicit complexity flags are classified by R-COMPLEX-02 / R-COMPLEX-01 below.
    fcReason = 'missing_field';
  }
  if (fcReason) {
    return {
      ...base,
      route: 'check_plus_verifier',
      matched_rule_id: 'R-COMPLEX-FC-01',
      ...(singleKind ? { artifact_kind: singleKind } : {}),
      criterion_check_ids: criteria.ids,
      reason_codes: [fcReason],
    };
  }

  const complex02Reasons: RouteReasonCode[] = [];
  if (count > 1) complex02Reasons.push('multi_artifact');
  if (flags.cross_artifact_consistency === true)
    complex02Reasons.push('cross_artifact_consistency');
  if (flags.external_fact_check === true) complex02Reasons.push('external_fact_check');
  if (flags.dynamic_content === true) complex02Reasons.push('dynamic_content');
  if (kindsRaw.some((kind) => isKnownArtifactKind(kind) && !isCheckOnlyArtifactKind(kind))) {
    complex02Reasons.push('artifact_kind_not_allowlisted');
  }
  if (complex02Reasons.length > 0) {
    return {
      ...base,
      route: 'check_plus_verifier',
      matched_rule_id: 'R-COMPLEX-02',
      ...(singleKind ? { artifact_kind: singleKind } : {}),
      criterion_check_ids: criteria.ids,
      reason_codes: complex02Reasons,
    };
  }

  const complex01Reasons: RouteReasonCode[] = [];
  if (flags.interactive_semantics === true) complex01Reasons.push('interactive_semantics');
  if (flags.user_intent_alignment === true) complex01Reasons.push('user_intent_alignment');
  if (acceptanceText.length > 0) complex01Reasons.push('semantic_criteria');
  if (complex01Reasons.length === 0) complex01Reasons.push('semantic_criteria');
  return {
    ...base,
    route: 'check_plus_verifier',
    matched_rule_id: 'R-COMPLEX-01',
    ...(singleKind ? { artifact_kind: singleKind } : {}),
    criterion_check_ids: criteria.ids,
    reason_codes: complex01Reasons,
  };
}

export function buildVerificationBrief(input: {
  readonly deliverableCount: number;
  readonly artifactKind?: string | undefined;
  readonly artifactKinds?: readonly string[] | undefined;
  readonly checkCriteria?: readonly unknown[] | undefined;
  readonly externalCommitment?: boolean | undefined;
  readonly flags?: RouteBriefFlags | undefined;
}): VerificationBrief {
  const brief: Record<string, unknown> = { deliverable_count: input.deliverableCount };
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
  if (input.flags !== undefined) {
    brief['flags'] = input.flags;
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
    check_only: 1,
    check_plus_verifier: 2,
    external_commitment: 3,
  };
  return rank[right] > rank[left] ? right : left;
}

export const FailureClassSchema = z.enum([
  'deliverable_defect',
  'missing_artifact',
  'worker_failed',
  'needs_user_decision',
  'approval_required',
  'verifier_unavailable',
  'billing_quota',
  'transient_provider',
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
] as const;
export type AcceptanceSafeSummaryKey = (typeof ACCEPTANCE_SAFE_SUMMARY_KEYS)[number];

export const AcceptanceEvidenceSchema = z
  .object({
    check_id: z.string().min(1).max(80),
    kind: z.enum(['deterministic', 'sandbox', 'browser', 'static', 'verifier']),
    status: CheckStatusSchema,
    summary_ref: z.string().min(1).max(400),
    evidence_ref: z.string().min(1).max(400).optional(),
    warning_code: z.string().min(1).max(120).optional(),
  })
  .strict()
  .superRefine((evidence, ctx) => {
    const known = isKnownCheckId(evidence.check_id);
    if (evidence.kind === 'deterministic' && !known) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['check_id'],
        message: 'deterministic evidence must use a closed ADR-0042 check id',
      });
    } else if (evidence.kind === 'verifier') {
      if (evidence.check_id !== 'verifier.semantic_review') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['check_id'],
          message: 'verifier evidence must use verifier.semantic_review',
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
      })
      .strict(),
    artifacts: z.array(HandoffArtifactSchema).max(64),
    acceptance_evidence: z.array(AcceptanceEvidenceSchema).max(64),
    failure: HandoffFailureSchema.optional(),
    unresolved: z.array(z.string().max(500)).max(32),
    retry: z
      .object({
        attempt: z.number().int().min(0).max(MAX_AUTO_ACCEPTANCE_RETRIES),
        max_attempts: z.number().int().min(0).max(MAX_AUTO_ACCEPTANCE_RETRIES),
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
