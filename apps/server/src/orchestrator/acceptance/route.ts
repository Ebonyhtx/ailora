import type { DatabaseSync } from 'node:sqlite';
import {
  ROUTE_MAPPING_VERSION,
  RouteDecisionSchema,
  deriveRouteDecision,
  isLegacyVerificationRoute,
  stricterVerificationRoute,
  type RouteBriefInput,
  type RouteDecision,
  type VerificationRoute,
} from '@ailora/protocol';
import { appendEventLog, withImmediateTx } from '../../db/index.js';
import type { RunRow } from '../checkpointer.js';
import {
  canonicalKindForArtifact,
  parseBrief,
  type BriefJson,
  type CollectedArtifact,
} from './artifacts.js';

function uniqueStrings<T extends string>(items: readonly T[]): T[] {
  const out: T[] = [];
  for (const item of items) if (!out.includes(item)) out.push(item);
  const seen = new Set(out);
  return [...seen];
}

function deriveInputFromBrief(params: {
  readonly brief: BriefJson;
  readonly criteria: readonly string[];
  readonly artifacts: readonly CollectedArtifact[];
  readonly forceExternalCommitment?: boolean | undefined;
  readonly externalCommitmentPreapproved?: boolean | undefined;
  readonly browserSmokeVerified?: boolean | undefined;
  readonly verifyDepthOverride?: 'auto' | 'deep' | undefined;
}): RouteBriefInput {
  const actualKinds = params.artifacts.map((artifact) => canonicalKindForArtifact(artifact));
  const declaredKinds = (params.brief.artifact_kinds ?? [])
    .map((kind) => (typeof kind === 'string' ? kind.trim() : ''))
    .filter(Boolean);
  const conclusionOnlyNoArtifacts =
    params.brief.delivery_mode === 'conclusion_only' && params.artifacts.length === 0;
  let kinds: string[];
  if (conclusionOnlyNoArtifacts) {
    kinds = [];
  } else if (params.artifacts.length > 0) {
    kinds = actualKinds;
  } else if (declaredKinds.length > 0) {
    kinds = declaredKinds;
  } else if (params.brief.artifact_kind && params.brief.artifact_kind.trim()) {
    kinds = [params.brief.artifact_kind.trim()];
  } else {
    kinds = [];
  }
  const count = conclusionOnlyNoArtifacts
    ? 0
    : params.artifacts.length > 0
      ? params.artifacts.length
      : (params.brief.deliverable_count ?? (kinds.length > 0 ? kinds.length : 0));
  const isAppBundle = params.artifacts.some(
    (artifact) => artifact.presentationSurface === 'app_bundle',
  );
  const effectiveVerifyDepth = params.verifyDepthOverride ?? params.brief.verify_depth;
  return {
    ...(params.brief.delivery_mode !== undefined
      ? { delivery_mode: params.brief.delivery_mode }
      : {}),
    deliverable_count: count,
    ...(kinds.length > 0 ? { artifact_kinds: kinds } : {}),
    acceptance_criteria: [...params.criteria],
    ...(params.brief.check_criteria !== undefined
      ? { check_criteria: params.brief.check_criteria }
      : {}),
    ...(params.brief.external_commitment !== undefined || params.forceExternalCommitment === true
      ? {
          external_commitment:
            params.brief.external_commitment === true || params.forceExternalCommitment === true,
        }
      : {}),
    ...(params.externalCommitmentPreapproved === true
      ? { external_commitment_preapproved: true }
      : {}),
    ...(effectiveVerifyDepth !== undefined ? { verify_depth: effectiveVerifyDepth } : {}),
    ...(params.browserSmokeVerified === true ? { browser_smoke_verified: true } : {}),
    ...(isAppBundle ? { is_app_bundle: true } : {}),
    ...(params.brief.flags !== undefined ? { flags: params.brief.flags } : {}),
    ...(params.brief.style_notes !== undefined ? { style_notes: params.brief.style_notes } : {}),
    ...(params.brief.human_judgment_criteria !== undefined
      ? { human_judgment_criteria: params.brief.human_judgment_criteria }
      : {}),
    ...(params.brief.human_checkpoints !== undefined
      ? { human_checkpoints: params.brief.human_checkpoints }
      : {}),
  };
}

function fallbackRouteFromRun(run: RunRow, criteria: readonly string[]): RouteDecision {
  const brief = parseBrief(run);
  return deriveRouteDecision({
    ...deriveInputFromBrief({ brief, criteria, artifacts: [] }),
    ...(run.route_human_checkpoint_required === 1
      ? {
          human_checkpoints:
            brief.human_checkpoints && brief.human_checkpoints.length > 0
              ? brief.human_checkpoints
              : [
                  {
                    id: 'declared_checkpoint',
                    kind: 'delivery' as const,
                    title: '确认交付',
                    required: true,
                  },
                ],
        }
      : {}),
  });
}

/** Loads the persisted route decision; legacy rows parse as-is (read-only projection). */
export function loadRouteDecision(run: RunRow, criteria: readonly string[]): RouteDecision {
  const raw = {
    route: run.verification_route ?? 'none',
    matched_rule_id: run.route_rule_id ?? 'R-NONE-01',
    ...(run.route_artifact_kind ? { artifact_kind: run.route_artifact_kind } : {}),
    criterion_check_ids: (() => {
      try {
        const parsed = JSON.parse(run.route_criterion_check_ids_json ?? '[]') as unknown;
        return Array.isArray(parsed) ? parsed.map(String) : [];
      } catch {
        return [];
      }
    })(),
    reason_codes: (() => {
      try {
        const parsed = JSON.parse(run.route_reason_codes_json ?? '[]') as unknown;
        return Array.isArray(parsed) ? parsed.map(String) : [];
      } catch {
        return [];
      }
    })(),
    mapping_version: run.route_mapping_version ?? '2026-12-16.v1',
    human_checkpoint_required: run.route_human_checkpoint_required === 1,
    human_checkpoint_reasons: (() => {
      try {
        const parsed = JSON.parse(run.route_human_checkpoint_reasons_json ?? '[]') as unknown;
        return Array.isArray(parsed) ? parsed.map(String) : [];
      } catch {
        return [];
      }
    })(),
  };
  const parsed = RouteDecisionSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  return fallbackRouteFromRun(run, criteria);
}

export function persistUpgradedRoute(
  db: DatabaseSync,
  runId: string,
  decision: RouteDecision,
  nowIso: string,
): void {
  withImmediateTx(db, () => {
    db.prepare(
      `UPDATE runs SET verification_route = ?, route_rule_id = ?, route_artifact_kind = ?,
         route_criterion_check_ids_json = ?, route_reason_codes_json = ?, route_mapping_version = ?,
         route_human_checkpoint_required = ?, route_human_checkpoint_reasons_json = ?,
         updated_at = ? WHERE id = ?`,
    ).run(
      decision.route,
      decision.matched_rule_id,
      decision.artifact_kind ?? null,
      JSON.stringify(decision.criterion_check_ids),
      JSON.stringify(decision.reason_codes),
      decision.mapping_version,
      decision.human_checkpoint_required ? 1 : 0,
      JSON.stringify(decision.human_checkpoint_reasons),
      nowIso,
      runId,
    );
    appendEventLog(db, {
      eventType: 'run.updated',
      entityType: 'run',
      entityId: runId,
      payload: {
        run_id: runId,
        phase: 'route_reconciled',
        verification_route: decision.route,
        matched_rule_id: decision.matched_rule_id,
        reason_codes: decision.reason_codes,
        human_checkpoint_required: decision.human_checkpoint_required,
        human_checkpoint_reasons: decision.human_checkpoint_reasons,
      },
      createdAt: nowIso,
    });
  });
}

function sameRouteDecision(left: RouteDecision, right: RouteDecision): boolean {
  return (
    left.route === right.route &&
    left.matched_rule_id === right.matched_rule_id &&
    (left.artifact_kind ?? '') === (right.artifact_kind ?? '') &&
    left.mapping_version === right.mapping_version &&
    left.human_checkpoint_required === right.human_checkpoint_required &&
    JSON.stringify(left.human_checkpoint_reasons) ===
      JSON.stringify(right.human_checkpoint_reasons) &&
    JSON.stringify(left.criterion_check_ids) === JSON.stringify(right.criterion_check_ids) &&
    JSON.stringify(left.reason_codes) === JSON.stringify(right.reason_codes)
  );
}

/**
 * Re-derives the route from the latest brief + collected artifacts (new routes/mapping only),
 * never downgrades a stricter active persisted route, never loses orthogonal human-gate flags,
 * and persists genuine upgrades. Legacy persisted routes are upgraded to the new mapping on
 * reconciliation; historical completed rows are only read via `loadRouteDecision`.
 */
export function reconcileRoute(params: {
  readonly db: DatabaseSync;
  readonly run: RunRow;
  readonly criteria: readonly string[];
  readonly brief: BriefJson;
  readonly artifacts: readonly CollectedArtifact[];
  readonly browserSmokeVerified?: boolean | undefined;
  readonly externalCommitmentPreapproved?: boolean | undefined;
  readonly verifyDepthOverride?: 'auto' | 'deep' | undefined;
}): RouteDecision {
  const { db, run, criteria, brief, artifacts } = params;
  const persisted = loadRouteDecision(run, criteria);
  const preapprovedExternal = params.externalCommitmentPreapproved === true;
  const forceExternal =
    persisted.route === 'external_commitment' ||
    persisted.matched_rule_id === 'R-EVAL-EXT-01' ||
    brief.external_commitment === true;
  let derived = deriveRouteDecision(
    deriveInputFromBrief({
      brief,
      criteria,
      artifacts,
      forceExternalCommitment: forceExternal,
      externalCommitmentPreapproved: preapprovedExternal,
      browserSmokeVerified: params.browserSmokeVerified,
      verifyDepthOverride: params.verifyDepthOverride,
    }),
  );

  const persistedIsLegacy =
    isLegacyVerificationRoute(persisted.route) ||
    persisted.mapping_version !== ROUTE_MAPPING_VERSION;

  // Legacy check_plus_verifier / human_checkpoint rows must never silently drop to a weaker
  // new route when re-reconciled.
  if (
    persistedIsLegacy &&
    (persisted.route === 'check_plus_verifier' || persisted.route === 'human_checkpoint') &&
    derived.route !== 'independent_eval'
  ) {
    derived = {
      ...derived,
      route: 'independent_eval',
      matched_rule_id: 'R-EVAL-FC-01',
      ...(persisted.artifact_kind ? { artifact_kind: persisted.artifact_kind } : {}),
      criterion_check_ids: persisted.criterion_check_ids,
      reason_codes: uniqueStrings([
        'incomplete_manifest',
        ...derived.reason_codes,
        ...persisted.reason_codes,
      ]),
      mapping_version: ROUTE_MAPPING_VERSION,
    };
  }

  const conclusionOnlyNoArtifacts =
    brief.delivery_mode === 'conclusion_only' && artifacts.length === 0;
  const persistedHumanReasons = !persistedIsLegacy
    ? persisted.human_checkpoint_reasons.filter(
        (reason) =>
          !(preapprovedExternal && reason === 'external_commitment') &&
          !(conclusionOnlyNoArtifacts && reason === 'human_only_artifact_kind'),
      )
    : persisted.human_checkpoint_reasons;
  const candidateHumanReasons = uniqueStrings([
    ...persistedHumanReasons,
    ...derived.human_checkpoint_reasons,
  ]);
  if (
    !preapprovedExternal &&
    (persisted.route === 'external_commitment' || derived.matched_rule_id === 'R-EVAL-EXT-01') &&
    !candidateHumanReasons.includes('external_commitment')
  ) {
    candidateHumanReasons.push('external_commitment');
  }
  // ADR-0116 (E3): standalone `declared_human_criteria` is non-blocking; retain it only as a
  // companion reason when a genuine blocking human gate is active.
  const hasGenuineBlockingHumanReason = candidateHumanReasons.some(
    (reason) =>
      reason === 'declared_checkpoint' ||
      reason === 'human_only_artifact_kind' ||
      reason === 'external_commitment',
  );
  const mergedHumanReasons = hasGenuineBlockingHumanReason
    ? candidateHumanReasons
    : candidateHumanReasons.filter((reason) => reason !== 'declared_human_criteria');
  const mergedHumanRequired = mergedHumanReasons.length > 0;

  const withHuman: RouteDecision = {
    ...derived,
    human_checkpoint_required: mergedHumanRequired,
    human_checkpoint_reasons: mergedHumanRequired ? mergedHumanReasons : [],
  };

  // ADR-0113 / ADR-0116 host-verified fast-track promotions (never downgrade when deep,
  // app_bundle, complex flags, or unapproved external commitment apply):
  // 1) Single-file static_html passed real Layer-0 Chromium smoke check (from R-EVAL-01 or R-EVAL-FC-01).
  // 2) Host-collected deliverables are single/homogeneous SURFACE_ONLY_ARTIFACT_KINDS (from
  //    R-EVAL-FC-01, or from R-EVAL-01 without deep/complex/non-doc locks).
  // 3) Zero-artifact R-EVAL-FC-01 with no external commitment / deep flag / human checkpoint
  //    reconciles cleanly to R-NONE-01.
  // 4) Pre-approved external action removes the external_commitment gate while routing local
  //    deliverables honestly according to their actual artifact kinds.
  const persistedLockedToDeep =
    persisted.reason_codes.includes('explicit_deep_verification') ||
    brief.verify_depth === 'deep' ||
    params.verifyDepthOverride === 'deep';
  const persistedHasNonDocEvalLock =
    persistedLockedToDeep ||
    persisted.reason_codes.includes('artifact_kind_not_allowlisted') ||
    persisted.reason_codes.includes('cross_artifact_consistency') ||
    persisted.reason_codes.includes('external_fact_check') ||
    persisted.reason_codes.includes('dynamic_content') ||
    persisted.reason_codes.includes('interactive_semantics') ||
    persisted.reason_codes.includes('user_intent_alignment') ||
    persisted.human_checkpoint_reasons.includes('human_only_artifact_kind') ||
    (!preapprovedExternal && persisted.human_checkpoint_reasons.includes('external_commitment'));
  const isEvalOrFc =
    persisted.matched_rule_id === 'R-EVAL-01' || persisted.matched_rule_id === 'R-EVAL-FC-01';

  const hostFastTrackAllowed =
    !persistedIsLegacy &&
    ((params.browserSmokeVerified === true &&
      !persistedLockedToDeep &&
      isEvalOrFc &&
      withHuman.route === 'surface_only' &&
      withHuman.matched_rule_id === 'R-SURFACE-01' &&
      withHuman.reason_codes.includes('verified_single_html_fast_track')) ||
      (artifacts.length > 0 &&
        !persistedLockedToDeep &&
        withHuman.route === 'surface_only' &&
        withHuman.matched_rule_id === 'R-SURFACE-01' &&
        (withHuman.reason_codes.includes('single_surface_only_artifact') ||
          withHuman.reason_codes.includes('surface_only_multi_artifact')) &&
        (persisted.matched_rule_id === 'R-EVAL-FC-01' ||
          (persisted.matched_rule_id === 'R-EVAL-01' && !persistedHasNonDocEvalLock))) ||
      (artifacts.length === 0 &&
        !persistedLockedToDeep &&
        persisted.matched_rule_id === 'R-EVAL-FC-01' &&
        withHuman.route === 'none' &&
        withHuman.matched_rule_id === 'R-NONE-01' &&
        !withHuman.human_checkpoint_required) ||
      (preapprovedExternal &&
        persisted.matched_rule_id === 'R-EVAL-EXT-01' &&
        withHuman.matched_rule_id !== 'R-EVAL-EXT-01'));

  let target: RouteDecision;
  if (persistedIsLegacy || hostFastTrackAllowed) {
    target = withHuman;
  } else {
    const stricter = stricterVerificationRoute(persisted.route, withHuman.route);
    if (stricter === persisted.route && persisted.route !== withHuman.route) {
      // Persisted route is stricter: keep it but preserve any newly required human reasons.
      target = {
        ...persisted,
        human_checkpoint_required: mergedHumanRequired,
        human_checkpoint_reasons: mergedHumanRequired ? mergedHumanReasons : [],
      };
    } else if (stricter === withHuman.route && withHuman.route !== persisted.route) {
      target = withHuman;
    } else {
      // Same route: adopt the freshly derived rule/reasons but keep the stricter artifact kind
      // and mapped checks when the derived manifest is less specific.
      target = {
        ...withHuman,
        ...(withHuman.artifact_kind
          ? {}
          : persisted.artifact_kind
            ? { artifact_kind: persisted.artifact_kind }
            : {}),
        criterion_check_ids:
          withHuman.criterion_check_ids.length > 0
            ? withHuman.criterion_check_ids
            : persisted.criterion_check_ids,
        reason_codes: uniqueStrings([...withHuman.reason_codes, ...persisted.reason_codes]),
      };
    }
  }

  if (sameRouteDecision(persisted, target)) return persisted;
  persistUpgradedRoute(db, run.id, target, new Date().toISOString());
  return target;
}

/** Legacy read-only display helper: old `passed` never silently becomes `verified_pass`. */
export function legacyAcceptanceLabel(row: {
  readonly acceptance_status?: string | null | undefined;
  readonly route_mapping_version?: string | null | undefined;
  readonly verification_route?: string | null | undefined;
}): string | null {
  if (row.acceptance_status !== 'passed') return null;
  if (row.route_mapping_version === ROUTE_MAPPING_VERSION) return null;
  if (
    row.verification_route === 'check_only' ||
    row.verification_route === 'surface_only' ||
    row.route_mapping_version === '2026-12-16.v1' ||
    row.route_mapping_version === '2026-12-17.v1'
  ) {
    return 'legacy_deterministic_passed_unverified';
  }
  return 'legacy_passed_unverified';
}

export function routeIsActiveEvalRoute(route: VerificationRoute): boolean {
  return route === 'independent_eval';
}
