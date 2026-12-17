import { z } from 'zod';
import { ApprovalScopeSchema, RiskTierSchema, type ApprovalScope, type RiskTier } from './runs.js';

export const ApprovalStatusSchema = z.enum(['pending', 'approved', 'denied', 'expired']);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalTupleSchema = z
  .object({
    connector: z.string().min(1).max(80),
    destination: z.string().min(1).max(256),
    use_case: z.string().min(1).max(120),
    scope: ApprovalScopeSchema,
  })
  .strict();

export type ApprovalTuple = z.infer<typeof ApprovalTupleSchema>;

export const ApprovalRecordSchema = z
  .object({
    id: z.string().min(1),
    run_id: z.string().min(1).nullable().optional(),
    step_id: z.string().min(1).nullable().optional(),
    connector: z.string().min(1).max(80),
    destination: z.string().min(1).max(256),
    use_case: z.string().min(1).max(120),
    scope: ApprovalScopeSchema,
    risk_tier: RiskTierSchema,
    status: ApprovalStatusSchema,
    impact_summary: z.string().min(1).max(500),
    script_preview: z.string().nullable().optional(),
    granted_by_device_id: z.string().min(1).nullable().optional(),
    expires_at: z.string().datetime({ offset: true }).nullable(),
    consumed_at: z.string().datetime({ offset: true }).nullable().optional(),
    created_at: z.string().datetime({ offset: true }),
    decided_at: z.string().datetime({ offset: true }).nullable().optional(),
    checkpoint_id: z.string().min(1).max(120).nullable().optional(),
    spend_fingerprint: z.string().max(160).nullable().optional(),
    dismissed_at: z.string().datetime({ offset: true }).nullable().optional(),
    dismissed_by_device_id: z.string().min(1).max(128).nullable().optional(),
    reissued_from_approval_id: z.string().min(1).max(120).nullable().optional(),
  })
  .strict();

export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const ApprovalDecisionInputSchema = z
  .object({
    decision: z.enum(['approve', 'deny']),
    scope: ApprovalScopeSchema.optional(),
    decided_by_device_id: z.string().min(1).max(128),
    biometric_verified: z.boolean().optional(),
    remember_for_routine: z.boolean().optional(),
    /** Persist a revocable capability-scope grant for this action tuple (ADR-0037/0046). */
    remember_scope: z.boolean().optional(),
    /** Persist a same-run/same-site/same-action browser session grant (ADR-0046). */
    remember_browser_session: z.boolean().optional(),
  })
  .strict();

export type ApprovalDecisionInput = z.infer<typeof ApprovalDecisionInputSchema>;

/**
 * Keeps `package:<manager>:<name>@<digest>` identities on stored approval/grant rows while
 * rendering a readable dependency-set label for approval cards, requests, and settings.
 */
export function formatApprovalDestinationLabel(
  useCase: string,
  destination: string,
  locale: 'zh' | 'en' = 'zh',
): string {
  if (useCase !== 'worker_package_install' || !destination.startsWith('package:')) {
    return destination;
  }
  const match = /^package:([^:]+):([^@]+)@([0-9a-f]{8})[0-9a-f]{8,56}$/.exec(destination);
  if (!match) return destination;
  const [, manager, name, digest8] = match;
  return locale === 'en'
    ? `${name} · ${manager} (deps ${digest8})`
    : `${name} · ${manager}（依赖集 ${digest8}）`;
}

export const BrowserSessionActionClassSchema = z.enum(['click', 'type']);
export type BrowserSessionActionClass = z.infer<typeof BrowserSessionActionClassSchema>;

export const BrowserSessionGrantSchema = z
  .object({
    id: z.string().min(1).max(128),
    run_id: z.string().min(1).max(128),
    site: z.string().min(1).max(256),
    action_class: BrowserSessionActionClassSchema,
    source_approval_id: z.string().min(1).max(128).nullable(),
    granted_by_device_id: z.string().min(1).max(128).nullable(),
    created_at: z.string(),
    revoked_at: z.string().nullable(),
  })
  .strict();
export type BrowserSessionGrant = z.infer<typeof BrowserSessionGrantSchema>;

export const CapabilityGrantSchema = z
  .object({
    id: z.string().min(1).max(128),
    connector: z.string().min(1).max(80),
    destination: z.string().min(1).max(256),
    use_case: z.string().min(1).max(120),
    source_approval_id: z.string().min(1).max(128).nullable(),
    granted_by_device_id: z.string().min(1).max(128).nullable(),
    created_at: z.string(),
    updated_at: z.string(),
    revoked_at: z.string().nullable(),
    use_count: z.number().int().nonnegative(),
    last_used_at: z.string().nullable(),
  })
  .strict();
export type CapabilityGrant = z.infer<typeof CapabilityGrantSchema>;

export function isScopePermittedForRisk(riskTier: RiskTier, scope: ApprovalScope): boolean {
  if (riskTier === 'high') {
    return scope === 'once';
  }
  return true;
}

export interface ApprovalMatchRequest {
  connector: string;
  destination: string;
  use_case: string;
  run_id?: string | undefined;
  nowMs?: number | undefined;
}

/**
 * Fail-closed verification that an approval record authorizes the exact requested action.
 */
export function isApprovalGrantActiveForRequest(
  record: ApprovalRecord,
  request: ApprovalMatchRequest,
): boolean {
  if (record.status !== 'approved') {
    return false;
  }
  if (!isScopePermittedForRisk(record.risk_tier, record.scope)) {
    return false;
  }
  if (
    record.connector !== request.connector ||
    record.destination !== request.destination ||
    record.use_case !== request.use_case
  ) {
    return false;
  }

  const nowMs = request.nowMs ?? Date.now();
  if (record.expires_at !== null) {
    const expiresMs = Date.parse(record.expires_at);
    if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
      return false;
    }
  } else if (record.scope !== 'always') {
    // Non-persistent grants without an explicit expiry fail closed.
    return false;
  }

  if (record.scope === 'once' && record.consumed_at != null) {
    return false;
  }

  if (record.scope === 'run') {
    if (!request.run_id || record.run_id !== request.run_id) {
      return false;
    }
  }

  return true;
}
