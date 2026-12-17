import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  ROUTE_MAPPING_VERSION,
  RouteDecisionSchema,
  VerificationBriefSchema,
  deriveRouteDecision,
  type HumanCheckpointReason,
  type RouteDecision,
  type RouteReasonCode,
  type VerificationBrief,
  type VerificationRoute,
} from '@ailora/protocol';
import {
  appendAuditLog,
  appendEventLog,
  getBriefRevision,
  getRunBriefVersion,
  insertBriefRevisionRow,
  listBriefRevisions,
  parseAcceptanceCriteriaJson,
  withImmediateTx,
  type BriefRevisionRow,
  type InsertBriefRevisionInput,
} from '../db/index.js';
import { projectModelText } from '../llm/index.js';
import type { RunRow } from './checkpointer.js';

const UPDATABLE_BRIEF_STATUSES = new Set<string>([
  'queued',
  'running',
  'awaiting_approval',
  'awaiting_user',
  'paused',
  'interrupted',
]);

const ROUTE_ONLY_REASON: Partial<Record<RouteReasonCode, VerificationRoute>> = {
  no_deliverable_no_external_commitment: 'none',
  single_allowlisted_artifact_all_criteria_mapped: 'check_only',
  external_commitment: 'external_commitment',
};

function uniqueStrings<T extends string>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function uniqueCheckReasons(items: readonly HumanCheckpointReason[]): HumanCheckpointReason[] {
  return uniqueStrings(items);
}

function reasonCodesForHumanReasons(reasons: readonly HumanCheckpointReason[]): RouteReasonCode[] {
  const out: RouteReasonCode[] = [];
  for (const reason of reasons) {
    const code: RouteReasonCode =
      reason === 'declared_human_criteria'
        ? 'human_judgment'
        : reason === 'declared_checkpoint'
          ? 'declared_human_checkpoint'
          : 'artifact_kind_not_verifiable';
    if (!out.includes(code)) out.push(code);
  }
  return out;
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // malformed persisted JSON falls back to an empty object
  }
  return {};
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.map((item) => String(item ?? ''));
  } catch {
    return [];
  }
}

function parseRouteDecisionRow(row: Partial<RunRow>, criteria: readonly string[]): RouteDecision {
  const raw = {
    route: row.verification_route ?? 'none',
    matched_rule_id: row.route_rule_id ?? 'R-NONE-01',
    ...(row.route_artifact_kind ? { artifact_kind: row.route_artifact_kind } : {}),
    criterion_check_ids: parseStringArray(row.route_criterion_check_ids_json),
    reason_codes: parseStringArray(row.route_reason_codes_json),
    mapping_version: row.route_mapping_version ?? '2026-12-16.v1',
    human_checkpoint_required: row.route_human_checkpoint_required === 1,
    human_checkpoint_reasons: parseStringArray(row.route_human_checkpoint_reasons_json),
  };
  const parsed = RouteDecisionSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  return deriveRouteDecision({ acceptance_criteria: [...criteria] });
}

function parseStoredBrief(raw: string | null | undefined): VerificationBrief {
  const obj = parseJsonObject(raw);
  const parsed = VerificationBriefSchema.safeParse(obj);
  return parsed.success ? parsed.data : {};
}

function deriveRouteFromBrief(
  brief: VerificationBrief,
  criteria: readonly string[],
): RouteDecision {
  return deriveRouteDecision({
    ...(brief.deliverable_count !== undefined
      ? { deliverable_count: brief.deliverable_count }
      : {}),
    ...(brief.artifact_kind !== undefined ? { artifact_kind: brief.artifact_kind } : {}),
    ...(brief.artifact_kinds !== undefined ? { artifact_kinds: brief.artifact_kinds } : {}),
    acceptance_criteria: [...criteria],
    ...(brief.check_criteria !== undefined ? { check_criteria: brief.check_criteria } : {}),
    ...(brief.external_commitment !== undefined
      ? { external_commitment: brief.external_commitment }
      : {}),
    ...(brief.flags !== undefined ? { flags: brief.flags } : {}),
    ...(brief.human_judgment_criteria !== undefined
      ? { human_judgment_criteria: brief.human_judgment_criteria }
      : {}),
    ...(brief.human_checkpoints !== undefined
      ? { human_checkpoints: brief.human_checkpoints }
      : {}),
  });
}

/**
 * Combines the persisted route with the route re-derived from a new brief without silently
 * dropping any stricter requirement (external commitment, verifier, human checkpoint, or a
 * proven check_only route). A route that can only become looser is preserved fail-closed.
 */
export function combineNoDowngradeRoutes(
  previous: RouteDecision,
  derived: RouteDecision,
): { readonly decision: RouteDecision; readonly downgradePrevented: boolean } {
  const prevExternal = previous.route === 'external_commitment';
  const derivedExternal = derived.route === 'external_commitment';
  const prevVerifier = previous.route === 'check_plus_verifier' || prevExternal;
  const derivedVerifier = derived.route === 'check_plus_verifier' || derivedExternal;
  const prevHuman = previous.route === 'human_checkpoint' || previous.human_checkpoint_required;
  const derivedHuman = derived.route === 'human_checkpoint' || derived.human_checkpoint_required;

  const needsExternal = prevExternal || derivedExternal;
  const needsVerifier = prevVerifier || derivedVerifier;
  const humanCheckpointReasons = uniqueCheckReasons([
    ...previous.human_checkpoint_reasons,
    ...derived.human_checkpoint_reasons,
  ]);
  const needsHuman = (prevHuman || derivedHuman) && humanCheckpointReasons.length > 0;
  const downgradePrevented =
    (prevExternal && !derivedExternal) ||
    (prevVerifier && !derivedVerifier) ||
    (prevHuman && !derivedHuman) ||
    (previous.route === 'check_only' && derived.route === 'none');

  let route: VerificationRoute;
  let matchedRuleId: RouteDecision['matched_rule_id'];
  if (needsExternal) {
    route = 'external_commitment';
    matchedRuleId = prevExternal ? previous.matched_rule_id : derived.matched_rule_id;
  } else if (needsVerifier) {
    route = 'check_plus_verifier';
    matchedRuleId =
      derived.route === 'check_plus_verifier'
        ? derived.matched_rule_id
        : previous.route === 'check_plus_verifier'
          ? previous.matched_rule_id
          : 'R-COMPLEX-FC-01';
  } else if (needsHuman) {
    route = 'human_checkpoint';
    matchedRuleId = 'R-HUMAN-01';
  } else if (previous.route === 'check_only' && derived.route === 'none') {
    route = 'check_only';
    matchedRuleId =
      previous.matched_rule_id === 'R-SIMPLE-01' ? previous.matched_rule_id : 'R-SIMPLE-01';
  } else {
    route = derived.route;
    matchedRuleId = derived.matched_rule_id;
  }

  const artifactKind = derived.artifact_kind ?? previous.artifact_kind;
  const criterionCheckIds =
    derived.criterion_check_ids.length > 0
      ? derived.criterion_check_ids
      : route === derived.route
        ? derived.criterion_check_ids
        : previous.criterion_check_ids;

  let reasonCodes: RouteReasonCode[] =
    route === derived.route
      ? [...derived.reason_codes]
      : uniqueStrings<RouteReasonCode>([...derived.reason_codes, ...previous.reason_codes]);
  if (needsHuman) {
    reasonCodes = uniqueStrings<RouteReasonCode>([
      ...reasonCodes,
      ...reasonCodesForHumanReasons(humanCheckpointReasons),
    ]);
  }
  reasonCodes = reasonCodes.filter((code) => {
    const routeOnly = ROUTE_ONLY_REASON[code];
    return !routeOnly || routeOnly === route;
  });
  if (reasonCodes.length === 0) {
    if (route === 'none') reasonCodes.push('no_deliverable_no_external_commitment');
    else if (route === 'check_only')
      reasonCodes.push('single_allowlisted_artifact_all_criteria_mapped');
    else if (route === 'human_checkpoint') reasonCodes.push('human_judgment');
    else if (route === 'external_commitment') reasonCodes.push('external_commitment');
    else reasonCodes.push('semantic_criteria');
  }

  const decision: RouteDecision = {
    route,
    matched_rule_id: matchedRuleId,
    ...(artifactKind ? { artifact_kind: artifactKind } : {}),
    criterion_check_ids: criterionCheckIds,
    reason_codes: reasonCodes,
    mapping_version: ROUTE_MAPPING_VERSION,
    human_checkpoint_required: needsHuman,
    human_checkpoint_reasons: needsHuman ? humanCheckpointReasons : [],
  };
  return { decision, downgradePrevented };
}

function sanitizeCriteria(raw: readonly string[]): string[] {
  return raw
    .map((criterion) =>
      projectModelText(String(criterion), { stripXmlTags: true })
        .replace(/\r\n/g, '\n')
        .trim()
        .slice(0, 500),
    )
    .filter((criterion) => criterion.length > 0)
    .slice(0, 24);
}

export interface UpdateRunBriefInput {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly cause?: 'steer' | 'override' | undefined;
  readonly createdBy: string;
  readonly acceptanceCriteria?: readonly string[] | undefined;
  readonly verificationBrief?: VerificationBrief | undefined;
  readonly instruction?: string | undefined;
  readonly nowIso?: string | undefined;
  readonly via?: string | undefined;
  readonly auditActor?: string | undefined;
  readonly auditPlane?:
    | 'interaction'
    | 'orchestrator'
    | 'capabilities'
    | 'steward'
    | 'approval'
    | 'vault'
    | 'db'
    | undefined;
  readonly auditAction?: string | undefined;
}

export interface UpdateRunBriefResult {
  readonly run: RunRow;
  readonly revision: BriefRevisionRow;
  readonly version: number;
  readonly previous_version: number;
  readonly routeDecision: RouteDecision;
  readonly route_downgrade_prevented: boolean;
  readonly criteria_changed: boolean;
  readonly brief_changed: boolean;
  readonly acknowledged: false;
  readonly pending: true;
  readonly signal_id: string | null;
}

/**
 * Applies a new brief snapshot to a non-terminal Run inside one `BEGIN IMMEDIATE` transaction:
 * bumps `runs.brief_version`, records an immutable `run_brief_revisions` row, updates criteria,
 * structured brief and route columns without silent downgrade, persists a durable steer signal
 * with the brief version when an instruction is supplied, and appends audit/event records.
 */
export function updateRunBrief(input: UpdateRunBriefInput): UpdateRunBriefResult {
  const db = input.db;
  const nowIso = input.nowIso ?? new Date().toISOString();
  const cause = input.cause ?? 'steer';
  const trimmedInstruction = input.instruction?.trim() ?? '';

  return withImmediateTx(db, () => {
    const existing = db.prepare('SELECT * FROM runs WHERE id = ?').get(input.runId) as
      RunRow | undefined;
    if (!existing || existing.agent_role === 'verifier') {
      throw new AiloraError('ERR_NOT_FOUND', `Run "${input.runId}" not found`);
    }
    if (!UPDATABLE_BRIEF_STATUSES.has(existing.status)) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Run "${input.runId}" is ${existing.status} and cannot accept brief revisions`,
      );
    }
    const previousVersion = getRunBriefVersion(db, existing.id);
    const nextVersion = previousVersion + 1;

    const previousCriteria = parseAcceptanceCriteriaJson(existing.acceptance_criteria_json);
    const previousBrief = parseStoredBrief(existing.verification_brief_json);
    const nextBrief =
      input.verificationBrief !== undefined
        ? (() => {
            const parsed = VerificationBriefSchema.safeParse(input.verificationBrief);
            if (!parsed.success) {
              throw new AiloraError('ERR_VALIDATION', 'Invalid verification_brief', {
                details: { issues: parsed.error.issues },
              });
            }
            return parsed.data;
          })()
        : previousBrief;
    const nextCriteria =
      input.acceptanceCriteria !== undefined
        ? sanitizeCriteria(input.acceptanceCriteria)
        : previousCriteria;

    const criteriaChanged = JSON.stringify(previousCriteria) !== JSON.stringify(nextCriteria);
    const briefChanged = JSON.stringify(previousBrief) !== JSON.stringify(nextBrief);
    const derivedRoute = deriveRouteFromBrief(nextBrief, nextCriteria);
    const previousRoute = parseRouteDecisionRow(existing, previousCriteria);
    const { decision: effectiveRoute, downgradePrevented } = combineNoDowngradeRoutes(
      previousRoute,
      derivedRoute,
    );

    const briefJson = JSON.stringify(nextBrief);
    db.prepare(
      `UPDATE runs SET
         acceptance_criteria_json = ?,
         verification_brief_json = ?,
         verification_route = ?,
         route_rule_id = ?,
         route_artifact_kind = ?,
         route_criterion_check_ids_json = ?,
         route_reason_codes_json = ?,
         route_mapping_version = ?,
         route_human_checkpoint_required = ?,
         route_human_checkpoint_reasons_json = ?,
         brief_version = ?,
         updated_at = ?
       WHERE id = ?`,
    ).run(
      JSON.stringify(nextCriteria),
      briefJson,
      effectiveRoute.route,
      effectiveRoute.matched_rule_id,
      effectiveRoute.artifact_kind ?? null,
      JSON.stringify(effectiveRoute.criterion_check_ids),
      JSON.stringify(effectiveRoute.reason_codes),
      effectiveRoute.mapping_version,
      effectiveRoute.human_checkpoint_required ? 1 : 0,
      JSON.stringify(effectiveRoute.human_checkpoint_reasons),
      nextVersion,
      nowIso,
      existing.id,
    );

    const revisionInput: InsertBriefRevisionInput = {
      db,
      runId: existing.id,
      version: nextVersion,
      briefJson,
      acceptanceCriteria: nextCriteria,
      routeDecision: effectiveRoute,
      cause,
      createdBy: input.createdBy,
      createdAt: nowIso,
    };
    insertBriefRevisionRow(revisionInput);
    const revision = getBriefRevision(db, existing.id, nextVersion)!;

    let signalId: string | null = null;
    if (trimmedInstruction) {
      signalId = `sig_${randomUUID().slice(0, 12)}`;
      db.prepare(
        `INSERT INTO router_signals (
           id, lane, source_layer, signal_type, thread_id, run_id, dedup_key,
           payload_json, status, attempts, available_at, created_at, updated_at
         ) VALUES (?, 'urgent', 'chat', 'worker.steer', ?, ?, NULL, ?, 'pending', 0, ?, ?, ?)`,
      ).run(
        signalId,
        existing.thread_id,
        existing.id,
        JSON.stringify({
          run_id: existing.id,
          action: 'steer',
          instruction: trimmedInstruction,
          brief_version: nextVersion,
        }),
        nowIso,
        nowIso,
        nowIso,
      );
    }

    const updated = db
      .prepare('SELECT * FROM runs WHERE id = ?')
      .get(existing.id) as unknown as RunRow;
    const metadata: Record<string, unknown> = {
      brief_version: nextVersion,
      previous_version: previousVersion,
      cause,
      via: input.via ?? cause,
      verification_route: effectiveRoute.route,
      route_rule_id: effectiveRoute.matched_rule_id,
      route_mapping_version: effectiveRoute.mapping_version,
      route_downgrade_prevented: downgradePrevented,
      criteria_changed: criteriaChanged,
      brief_changed: briefChanged,
      has_instruction: trimmedInstruction.length > 0,
    };
    if (signalId) metadata['signal_id'] = signalId;

    appendEventLog(db, {
      eventType: 'run.updated',
      entityType: 'run',
      entityId: existing.id,
      payload: {
        run_id: existing.id,
        phase: 'brief_updated',
        brief_version: nextVersion,
        previous_version: previousVersion,
        verification_route: effectiveRoute.route,
        route_rule_id: effectiveRoute.matched_rule_id,
        route_downgrade_prevented: downgradePrevented,
      },
      createdAt: nowIso,
    });
    appendAuditLog(db, {
      actor: input.auditActor ?? input.createdBy,
      plane: input.auditPlane ?? 'orchestrator',
      action: 'run.brief_updated',
      targetRef: existing.id,
      metadata,
      timestamp: nowIso,
    });
    if (input.auditAction && input.auditAction !== 'run.brief_updated') {
      appendAuditLog(db, {
        actor: input.auditActor ?? input.createdBy,
        plane: input.auditPlane ?? 'interaction',
        action: input.auditAction,
        targetRef: existing.id,
        metadata: {
          via: input.via ?? cause,
          brief_version: nextVersion,
          previous_version: previousVersion,
          ...(signalId ? { signal_id: signalId } : {}),
        },
        timestamp: nowIso,
      });
    }

    return {
      run: updated,
      revision,
      version: nextVersion,
      previous_version: previousVersion,
      routeDecision: effectiveRoute,
      route_downgrade_prevented: downgradePrevented,
      criteria_changed: criteriaChanged,
      brief_changed: briefChanged,
      acknowledged: false,
      pending: true,
      signal_id: signalId,
    };
  });
}

export function listRunBriefRevisions(
  db: DatabaseSync,
  runId: string,
  limit = 50,
): BriefRevisionRow[] {
  return listBriefRevisions(db, runId, limit);
}
