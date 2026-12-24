import { z } from 'zod';
import { ApprovalScopeSchema, RiskTierSchema, type ApprovalScope, type RiskTier } from './runs.js';
import { AutonomyOfferSchema } from './autonomy.js';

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
    autonomy_offers: z.array(AutonomyOfferSchema).max(4).optional(),
  })
  .strict();

export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const ApprovalDecisionInputSchema = z
  .object({
    decision: z.enum(['approve', 'deny']),
    scope: ApprovalScopeSchema.optional(),
    decided_by_device_id: z.string().min(1).max(128),
    /** Server-generated offer chosen from the approval card (ADR-0083). */
    remember_offer_id: z.string().min(1).max(128).optional(),
  })
  .strict();

export type ApprovalDecisionInput = z.infer<typeof ApprovalDecisionInputSchema>;

/**
 * Candidate sandbox use cases whose grant model is reserved for exact goal-workspace
 * targets (ADR-0067 E2-1 option A, wired in production by ADR-0072). Only exact canonical
 * `goal:<goal-id>:<relative-path>` targets backed by an active Goal workspace resolve;
 * own-workspace `tasks/<run-id>` work stays default-allowed and never uses these grants.
 */
export const REVERSIBLE_WRITE_GRANT_USE_CASES = [
  'worker_shell_exec',
  'worker_shell_job',
  'worker_test_run',
  'worker_build_run',
  'worker_acceptance_check',
] as const;

const REVERSIBLE_WRITE_GRANT_USE_CASE_SET: ReadonlySet<string> = new Set(
  REVERSIBLE_WRITE_GRANT_USE_CASES,
);

export function isReversibleWriteGrantUseCase(useCase: string): boolean {
  return REVERSIBLE_WRITE_GRANT_USE_CASE_SET.has(useCase.trim());
}

export interface ReversibleWriteGrantDestination {
  readonly goal_id: string;
  readonly relative_path: string;
}

/**
 * Parses an exact goal-workspace destination binding (`goal:<goal-id>:<relative-path>`).
 * Wildcards, prefixes, absolute paths, traversal segments, control characters and
 * alternate separators are rejected; the target resolver must additionally confirm the
 * exact target exists before any grant is created or consumed.
 */
export function parseReversibleWriteGrantDestination(
  destination: string,
): ReversibleWriteGrantDestination | null {
  const raw = destination.trim();
  if (
    !raw.startsWith('goal:') ||
    raw.includes('*') ||
    raw.includes('?') ||
    raw.includes('#') ||
    raw.includes('\\')
  ) {
    return null;
  }
  const rest = raw.slice('goal:'.length);
  const splitAt = rest.indexOf(':');
  if (splitAt <= 0 || splitAt === rest.length - 1) return null;
  const goalId = rest.slice(0, splitAt);
  const relativePath = rest.slice(splitAt + 1);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(goalId)) return null;
  if (relativePath.length > 200 || relativePath.startsWith('/') || relativePath.endsWith('/')) {
    return null;
  }
  if (relativePath.includes(':') || relativePath.includes('%')) return null;
  for (const ch of relativePath) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return null;
  }
  const segments = relativePath.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return null;
  return { goal_id: goalId, relative_path: relativePath };
}

/**
 * Keeps `package:<manager>:<name>@<digest>` identities on stored approval/grant rows while
 * rendering a readable dependency-set label for approval cards, requests, and settings.
 */
export function formatApprovalDestinationLabel(
  useCase: string,
  destination: string,
  locale: 'zh' | 'en' = 'zh',
): string {
  if (isReversibleWriteGrantUseCase(useCase)) {
    const parsed = parseReversibleWriteGrantDestination(destination);
    if (!parsed) return destination;
    return locale === 'en'
      ? `Goal workspace ${parsed.goal_id} · ${parsed.relative_path}`
      : `关注目标工作区 ${parsed.goal_id} · ${parsed.relative_path}`;
  }
  if (
    useCase === 'runner_file_read' ||
    useCase === 'runner_file_write' ||
    useCase === 'runner_command'
  ) {
    return locale === 'en' ? 'Project workspace' : '项目工作区';
  }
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
    expires_at: z.string().nullable().optional(),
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
  // ADR-0083: legacy run/always approvals are history only. Runtime authorization requires
  // a single-use once approval or a server-offered autonomy grant.
  if (record.scope !== 'once') {
    return false;
  }
  if (
    record.connector !== request.connector ||
    record.destination !== request.destination ||
    record.use_case !== request.use_case
  ) {
    return false;
  }
  if (record.run_id !== request.run_id) {
    return false;
  }

  const nowMs = request.nowMs ?? Date.now();
  if (record.expires_at === null) {
    // Single-use approvals without an explicit expiry fail closed.
    return false;
  }
  const expiresMs = Date.parse(record.expires_at);
  if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
    return false;
  }

  if (record.consumed_at != null) {
    return false;
  }

  return true;
}
