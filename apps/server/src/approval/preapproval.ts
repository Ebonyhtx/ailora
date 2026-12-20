import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  ApprovalPreapprovalCreateSchema,
  ApprovalPreapprovalSchema,
  BrowserSessionGrantSchema,
  CapabilityGrantSchema,
  isReversibleWriteGrantUseCase,
  normalizeOrigin,
  REVERSIBLE_WRITE_GRANT_USE_CASES,
  type ApprovalPreapproval,
  type ApprovalPreapprovalCreate,
  type BrowserSessionActionClass,
  type BrowserSessionGrant,
  type CapabilityGrant,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import {
  bindReversibleWriteGrantTarget,
  createGoalReversibleWriteTargetResolver,
  tryBindReversibleWriteGrantTarget,
  type BoundReversibleWriteGrantTarget,
  type ReversibleWriteTargetResolver,
  DENY_ALL_REVERSIBLE_WRITE_TARGETS,
} from './reversible-write-grants.js';

const MAX_GENERAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PAYMENT_PREAPPROVAL_TTL_MS = 15 * 60 * 1000;

const PAYMENT_USE_CASE_RE = /(?:payment|purchase|checkout|pay\b|buy\b)/i;

/**
 * Explicit allowlist of read-only capability use cases that may be remembered as a
 * long-lived capability grant or bound to a routine pre-approval (ADR-0037). Everything
 * else — payments, deletes, external sends, browser interactions, external agents and
 * arbitrary MCP tool names — is fail-closed and requires a fresh per-action approval.
 */
export const GRANTABLE_CAPABILITY_USE_CASES: ReadonlySet<string> = new Set([
  'worker_web_fetch',
  'worker_web_search',
  'interaction_web_read',
  'read_docs',
  'read_feed',
]);

/**
 * Capability-grant allowlist (ADR-0037 + ADR-0046). In addition to the read-only scopes,
 * `worker_package_install` may be remembered after an explicit approval; its destination is
 * the deterministic package identity (`package:<manager>:<name>@<digest>`), so changed
 * manifests/lockfiles require fresh approval. Payments, deletes and external sends are never
 * present here.
 */
export const CAPABILITY_GRANT_USE_CASES: ReadonlySet<string> = new Set([
  ...GRANTABLE_CAPABILITY_USE_CASES,
  'worker_package_install',
]);

/**
 * Reversible sandbox work inside the run's own `tasks/<run-id>/` workspace is allowed by
 * default (ADR-0037): file writes, build/test commands and acceptance checks never create
 * approval cards or capability switches. Package installation was removed from this set by
 * ADR-0046 and requires explicit approval or a package-scoped remembered grant.
 */
export const OWN_WORKSPACE_REVERSIBLE_SANDBOX_USE_CASES: ReadonlySet<string> = new Set(
  REVERSIBLE_WRITE_GRANT_USE_CASES,
);

export function isOwnWorkspaceReversibleSandboxAction(input: {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly run_id: string;
  readonly risk_tier?: string | undefined;
}): boolean {
  if (input.connector.trim().toLowerCase() !== 'sandbox') return false;
  if (input.risk_tier === 'high') return false;
  if (!OWN_WORKSPACE_REVERSIBLE_SANDBOX_USE_CASES.has(input.use_case.trim())) return false;
  const normalizedDestination = input.destination.trim().replace(/\/+$/, '');
  const runId = input.run_id.trim();
  if (!runId) return false;
  return normalizedDestination === `tasks/${runId}`;
}

interface CapabilityGrantRow {
  id: string;
  connector: string;
  destination: string;
  use_case: string;
  source_approval_id: string | null;
  granted_by_device_id: string | null;
  created_at: string;
  updated_at: string;
  revoked_at: string | null;
  use_count: number;
  last_used_at: string | null;
}

function capabilityGrantRowToRecord(row: CapabilityGrantRow): CapabilityGrant {
  return CapabilityGrantSchema.parse({
    id: row.id,
    connector: row.connector,
    destination: row.destination,
    use_case: row.use_case,
    source_approval_id: row.source_approval_id,
    granted_by_device_id: row.granted_by_device_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    revoked_at: row.revoked_at,
    use_count: row.use_count,
    last_used_at: row.last_used_at,
  });
}

interface PreapprovalRow {
  id: string;
  connector: string;
  destination: string;
  use_case: string;
  merchant: string | null;
  max_amount_usd: number | null;
  currency: string;
  constraints_json: string;
  expires_at: string;
  granted_by_device_id: string | null;
  revoked_at: string | null;
  created_at: string;
  routine_id: string | null;
  max_actions: number | null;
  used_count: number;
}

function parseConstraints(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function rowToRecord(row: PreapprovalRow): ApprovalPreapproval {
  return ApprovalPreapprovalSchema.parse({
    id: row.id,
    connector: row.connector,
    destination: row.destination,
    use_case: row.use_case,
    merchant: row.merchant,
    max_amount_usd: row.max_amount_usd,
    currency: row.currency,
    constraints: parseConstraints(row.constraints_json),
    expires_at: row.expires_at,
    granted_by_device_id: row.granted_by_device_id,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
    routine_id: row.routine_id ?? null,
    max_actions: row.max_actions ?? null,
    used_count: row.used_count ?? 0,
  });
}

export interface PreapprovalMatchRequest {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly merchant?: string | undefined;
  readonly amountUsd?: number | undefined;
  readonly routineId?: string | undefined;
  readonly nowMs?: number | undefined;
}

export interface ConsumePreapprovalRequest {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly runId: string;
  readonly routineId?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly actor?: string | undefined;
}

/**
 * Range-bound pre-approvals (`ADR-0023` Section 7). Payments/purchases are capped to a
 * short-lived range grant (<=15 min) and ALWAYS additionally require a fresh per-action
 * `once` approval at execution time; pre-approvals never become long-lived payment permits.
 */
export class PreapprovalStore {
  constructor(
    private readonly db: DatabaseSync,
    readonly reversibleWriteTargets: ReversibleWriteTargetResolver = createGoalReversibleWriteTargetResolver(
      db,
    ),
  ) {}

  static isPaymentUseCase(useCase: string): boolean {
    return PAYMENT_USE_CASE_RE.test(useCase);
  }

  /** Capability grants are limited to the explicit allowlist (read-only + package install). */
  static isGrantableCapabilityUseCase(useCase: string): boolean {
    return CAPABILITY_GRANT_USE_CASES.has(useCase.trim());
  }

  /**
   * Reversible-write use cases share the own-workspace sandbox set; ADR-0067 E2-1 option A
   * (amended by ADR-0072) keeps them outside the generic capability allowlist and grants them
   * only when an exact active Goal workspace target resolves.
   */
  static isReversibleWriteGrantCandidate(useCase: string): boolean {
    return isReversibleWriteGrantUseCase(useCase);
  }

  /** Whether the exact action tuple can be remembered (allowlist or a bound reversible-write target). */
  isGrantableCapabilityAction(input: {
    readonly connector: string;
    readonly destination: string;
    readonly use_case: string;
  }): boolean {
    if (PreapprovalStore.isGrantableCapabilityUseCase(input.use_case)) return true;
    return tryBindReversibleWriteGrantTarget(input, this.reversibleWriteTargets) !== null;
  }

  /** Returns the exact goal-workspace binding for a reversible-write action, or null when unresolved. */
  resolveReversibleWriteGrantTarget(input: {
    readonly connector: string;
    readonly destination: string;
    readonly use_case: string;
  }): BoundReversibleWriteGrantTarget | null {
    return tryBindReversibleWriteGrantTarget(input, this.reversibleWriteTargets);
  }

  /** Routine-bound / standing pre-approvals remain limited to read-only allowlisted scopes. */
  static isRoutineGrantableUseCase(useCase: string): boolean {
    return GRANTABLE_CAPABILITY_USE_CASES.has(useCase.trim());
  }

  /** Safety red lines and unknown scopes never auto-execute from a routine scoped preapproval. */
  static isNonDelegableUseCase(useCase: string): boolean {
    return !PreapprovalStore.isRoutineGrantableUseCase(useCase);
  }

  /** Benign browser click/type session grants (ADR-0046); red-line intents are never grantable. */
  static isBrowserSessionGrantableUseCase(useCase: string): boolean {
    const clean = useCase.trim();
    return clean === 'browser_click' || clean === 'browser_type';
  }

  create(
    rawInput: ApprovalPreapprovalCreate,
    actorDeviceId: string,
    nowMs = Date.now(),
  ): ApprovalPreapproval {
    const parsed = ApprovalPreapprovalCreateSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid pre-approval payload', {
        details: { issues: parsed.error.issues },
      });
    }
    const input = parsed.data;
    if (input.destination.includes('*')) {
      throw new AiloraError('ERR_VALIDATION', 'Pre-approval destinations cannot contain wildcards');
    }
    const expiresMs = Date.parse(input.expires_at);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
      throw new AiloraError('ERR_VALIDATION', 'Pre-approval expires_at must be in the future');
    }
    const isPayment = PreapprovalStore.isPaymentUseCase(input.use_case);
    if (isPayment) {
      if (input.routine_id) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Payment pre-approvals cannot be bound to an unattended routine; fresh once confirmation is always required',
        );
      }
      if (!input.merchant || !input.max_amount_usd) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Payment/purchase pre-approvals must bind merchant and max_amount_usd',
        );
      }
      if (expiresMs - nowMs > MAX_PAYMENT_PREAPPROVAL_TTL_MS) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Payment/purchase pre-approvals cannot exceed 15 minutes; fresh confirmation is required at payment time',
        );
      }
    } else if (expiresMs - nowMs > MAX_GENERAL_TTL_MS) {
      throw new AiloraError('ERR_VALIDATION', 'Pre-approval lifetime cannot exceed 30 days');
    }

    if (input.routine_id && PreapprovalStore.isNonDelegableUseCase(input.use_case)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Payments, deletes, and external sends cannot be granted to an unattended routine',
      );
    }
    if (!isPayment && PreapprovalStore.isNonDelegableUseCase(input.use_case)) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Only read-only allowlisted capability scopes can be remembered as standing pre-approvals',
      );
    }
    if (input.routine_id) {
      const routine = this.db.prepare('SELECT id FROM routines WHERE id = ?').get(input.routine_id);
      if (!routine) {
        throw new AiloraError('ERR_NOT_FOUND', `Routine "${input.routine_id}" not found`);
      }
    }
    const maxActions = input.max_actions ?? (input.routine_id ? 200 : null);
    const nowIso = new Date(nowMs).toISOString();
    const id = `pre_${randomUUID()}`;
    return withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO approval_preapprovals (
             id, connector, destination, use_case, merchant, max_amount_usd, currency,
             constraints_json, expires_at, granted_by_device_id, revoked_at, created_at,
             routine_id, max_actions, used_count
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0)`,
        )
        .run(
          id,
          input.connector.trim().toLowerCase(),
          input.destination.trim(),
          input.use_case.trim(),
          input.merchant?.trim() || null,
          input.max_amount_usd ?? null,
          input.currency.toUpperCase(),
          JSON.stringify(input.constraints ?? {}),
          input.expires_at,
          actorDeviceId,
          nowIso,
          input.routine_id ?? null,
          maxActions,
        );
      const created = this.db
        .prepare('SELECT * FROM approval_preapprovals WHERE id = ?')
        .get(id) as unknown as PreapprovalRow;
      appendAuditLog(this.db, {
        actor: actorDeviceId,
        plane: 'approval',
        action: 'preapproval.created',
        targetRef: id,
        metadata: {
          connector: created.connector,
          destination: created.destination,
          use_case: created.use_case,
          merchant: created.merchant,
          max_amount_usd: created.max_amount_usd,
          expires_at: created.expires_at,
          routine_id: created.routine_id,
          max_actions: created.max_actions,
        },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'preapproval',
        entityId: id,
        payload: {
          preapproval_id: id,
          connector: created.connector,
          use_case: created.use_case,
          routine_id: created.routine_id,
        },
        createdAt: nowIso,
      });
      return rowToRecord(created);
    });
  }

  list(includeRevoked = false): readonly ApprovalPreapproval[] {
    const rows = (includeRevoked
      ? this.db
          .prepare('SELECT * FROM approval_preapprovals ORDER BY created_at DESC LIMIT 200')
          .all()
      : this.db
          .prepare(
            'SELECT * FROM approval_preapprovals WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 200',
          )
          .all()) as unknown as PreapprovalRow[];
    return rows.map(rowToRecord);
  }

  getById(id: string): ApprovalPreapproval | null {
    const row = this.db.prepare('SELECT * FROM approval_preapprovals WHERE id = ?').get(id) as
      PreapprovalRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  revoke(id: string, actor: string, nowMs = Date.now()): ApprovalPreapproval {
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTx(this.db, () => {
      const row = this.db.prepare('SELECT * FROM approval_preapprovals WHERE id = ?').get(id) as
        PreapprovalRow | undefined;
      if (!row) throw new AiloraError('ERR_NOT_FOUND', `Pre-approval "${id}" not found`);
      if (!row.revoked_at) {
        this.db
          .prepare('UPDATE approval_preapprovals SET revoked_at = ? WHERE id = ?')
          .run(nowIso, id);
        appendAuditLog(this.db, {
          actor,
          plane: 'approval',
          action: 'preapproval.revoked',
          targetRef: id,
          metadata: { connector: row.connector, use_case: row.use_case },
          timestamp: nowIso,
        });
      }
      return rowToRecord(
        this.db
          .prepare('SELECT * FROM approval_preapprovals WHERE id = ?')
          .get(id) as unknown as PreapprovalRow,
      );
    });
  }

  findMatch(request: PreapprovalMatchRequest): ApprovalPreapproval | null {
    const nowMs = request.nowMs ?? Date.now();
    const rows = this.db
      .prepare(
        `SELECT * FROM approval_preapprovals
         WHERE connector = ? AND destination = ? AND use_case = ? AND revoked_at IS NULL
         ORDER BY created_at DESC LIMIT 10`,
      )
      .all(
        request.connector.trim().toLowerCase(),
        request.destination.trim(),
        request.use_case.trim(),
      ) as unknown as PreapprovalRow[];

    for (const row of rows) {
      if (Date.parse(row.expires_at) <= nowMs) continue;
      if (request.routineId) {
        if (row.routine_id !== request.routineId) continue;
      } else if (row.routine_id !== null) {
        continue;
      }
      if (row.max_actions !== null && row.used_count >= row.max_actions) continue;
      if (
        row.merchant &&
        (!request.merchant ||
          row.merchant.trim().toLowerCase() !== request.merchant.trim().toLowerCase())
      ) {
        continue;
      }
      if (row.max_amount_usd !== null) {
        if (request.amountUsd === undefined || request.amountUsd > row.max_amount_usd) {
          continue;
        }
      }
      return rowToRecord(row);
    }
    return null;
  }

  /**
   * Atomically consumes one action from a routine-bound, non-payment pre-approval.
   * Returns null when no matching active grant remains (fail-closed to the approval flow).
   */
  consumeForRoutineAction(request: ConsumePreapprovalRequest): ApprovalPreapproval | null {
    const routineId = request.routineId;
    if (!routineId) return null;
    if (PreapprovalStore.isNonDelegableUseCase(request.use_case)) return null;
    const nowMs = request.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const connector = request.connector.trim().toLowerCase();
    const destination = request.destination.trim();
    const useCase = request.use_case.trim();

    return withImmediateTx(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT * FROM approval_preapprovals
           WHERE connector = ? AND destination = ? AND use_case = ? AND routine_id = ?
             AND revoked_at IS NULL
           ORDER BY created_at DESC LIMIT 10`,
        )
        .all(connector, destination, useCase, routineId) as unknown as PreapprovalRow[];
      for (const row of rows) {
        if (Date.parse(row.expires_at) <= nowMs) continue;
        if (row.max_actions !== null && row.used_count >= row.max_actions) continue;
        const res = this.db
          .prepare(
            `UPDATE approval_preapprovals
             SET used_count = used_count + 1
             WHERE id = ? AND revoked_at IS NULL
               AND (max_actions IS NULL OR used_count < max_actions)`,
          )
          .run(row.id);
        if (res.changes !== 1) continue;
        appendAuditLog(this.db, {
          actor: request.actor ?? 'system:approval-authorizer',
          plane: 'approval',
          action: 'preapproval.consumed',
          targetRef: row.id,
          metadata: {
            run_id: request.runId,
            routine_id: routineId,
            connector,
            destination,
            use_case: useCase,
            used_count: row.used_count + 1,
            max_actions: row.max_actions,
          },
          timestamp: nowIso,
        });
        const updated = this.db
          .prepare('SELECT * FROM approval_preapprovals WHERE id = ?')
          .get(row.id) as unknown as PreapprovalRow;
        return rowToRecord(updated);
      }
      return null;
    });
  }

  /**
   * Creates (or deduplicates/merges) a revocable capability-scope grant for an exact
   * connector/destination/use_case tuple. Safety red lines (payments, permanent deletes,
   * external sends) are rejected here and never stored as long-lived grants.
   */
  static validateCapabilityGrantTarget(
    input: {
      readonly connector: string;
      readonly destination: string;
      readonly use_case: string;
    },
    options?: { readonly reversibleWriteTargets?: ReversibleWriteTargetResolver | undefined },
  ): {
    readonly connector: string;
    readonly destination: string;
    readonly useCase: string;
    readonly reversibleWriteTarget?: BoundReversibleWriteGrantTarget | undefined;
  } {
    const connector = input.connector.trim().toLowerCase();
    const destination = input.destination.trim();
    const useCase = input.use_case.trim();
    if (!connector || !destination || !useCase) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Capability grant requires connector, destination and use case',
      );
    }
    if (destination.includes('*')) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Capability grant destinations cannot contain wildcards',
      );
    }
    if (PreapprovalStore.isReversibleWriteGrantCandidate(useCase)) {
      const reversibleWriteTarget = bindReversibleWriteGrantTarget(
        { connector, destination, use_case: useCase },
        options?.reversibleWriteTargets ?? DENY_ALL_REVERSIBLE_WRITE_TARGETS,
      );
      return { connector, destination, useCase, reversibleWriteTarget };
    }
    if (!PreapprovalStore.isGrantableCapabilityUseCase(useCase)) {
      throw new AiloraError(
        'ERR_APPROVAL_HIGH_RISK_SCOPE',
        'Payments, permanent deletes, and external sends always require a fresh per-action confirmation',
      );
    }
    if (useCase === 'worker_package_install') {
      if (connector !== 'sandbox') {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Package install grants require the sandbox connector',
        );
      }
      if (!/^package:[a-z0-9.+-]+:[A-Za-z0-9._-]+@[0-9a-f]{16,64}$/.test(destination)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          'Package install grants require a deterministic package identity destination',
        );
      }
    }
    return { connector, destination, useCase };
  }

  createCapabilityGrant(input: {
    readonly connector: string;
    readonly destination: string;
    readonly use_case: string;
    readonly source_approval_id?: string | null | undefined;
    readonly actorDeviceId?: string | null | undefined;
    readonly nowMs?: number | undefined;
  }): {
    readonly grant: CapabilityGrant;
    readonly merged: boolean;
    readonly reversibleWriteTarget?: BoundReversibleWriteGrantTarget | undefined;
  } {
    const { connector, destination, useCase, reversibleWriteTarget } =
      PreapprovalStore.validateCapabilityGrantTarget(
        {
          connector: input.connector,
          destination: input.destination,
          use_case: input.use_case,
        },
        { reversibleWriteTargets: this.reversibleWriteTargets },
      );
    const targetMetadata = reversibleWriteTarget
      ? {
          target_binding: {
            goal_id: reversibleWriteTarget.goal_id,
            relative_path: reversibleWriteTarget.relative_path,
          },
        }
      : {};
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTx(this.db, () => {
      const existing = this.db
        .prepare(
          `SELECT * FROM capability_grants
           WHERE connector = ? AND destination = ? AND use_case = ? AND revoked_at IS NULL
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(connector, destination, useCase) as CapabilityGrantRow | undefined;
      if (existing) {
        this.db
          .prepare(
            `UPDATE capability_grants
             SET updated_at = ?,
                 source_approval_id = COALESCE(source_approval_id, ?),
                 granted_by_device_id = COALESCE(granted_by_device_id, ?)
             WHERE id = ?`,
          )
          .run(nowIso, input.source_approval_id ?? null, input.actorDeviceId ?? null, existing.id);
        appendAuditLog(this.db, {
          actor: input.actorDeviceId ?? 'system:approval-gate',
          plane: 'approval',
          action: 'capability_grant.merged',
          targetRef: existing.id,
          metadata: { connector, destination, use_case: useCase, ...targetMetadata },
          timestamp: nowIso,
        });
        const merged = this.db
          .prepare('SELECT * FROM capability_grants WHERE id = ?')
          .get(existing.id) as unknown as CapabilityGrantRow;
        return {
          grant: capabilityGrantRowToRecord(merged),
          merged: true,
          ...(reversibleWriteTarget ? { reversibleWriteTarget } : {}),
        };
      }
      const id = `cap_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO capability_grants (
             id, connector, destination, use_case, source_approval_id,
             granted_by_device_id, created_at, updated_at, revoked_at, use_count, last_used_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL)`,
        )
        .run(
          id,
          connector,
          destination,
          useCase,
          input.source_approval_id ?? null,
          input.actorDeviceId ?? null,
          nowIso,
          nowIso,
        );
      appendAuditLog(this.db, {
        actor: input.actorDeviceId ?? 'system:approval-gate',
        plane: 'approval',
        action: 'capability_grant.created',
        targetRef: id,
        metadata: {
          connector,
          destination,
          use_case: useCase,
          source_approval_id: input.source_approval_id ?? null,
          ...targetMetadata,
        },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'settings.updated',
        entityType: 'capability_grant',
        entityId: id,
        payload: { capability_grant_id: id, connector, destination, use_case: useCase },
        createdAt: nowIso,
      });
      const created = this.db
        .prepare('SELECT * FROM capability_grants WHERE id = ?')
        .get(id) as unknown as CapabilityGrantRow;
      return {
        grant: capabilityGrantRowToRecord(created),
        merged: false,
        ...(reversibleWriteTarget ? { reversibleWriteTarget } : {}),
      };
    });
  }

  listCapabilityGrants(includeRevoked = false): readonly CapabilityGrant[] {
    const rows = (includeRevoked
      ? this.db.prepare('SELECT * FROM capability_grants ORDER BY created_at DESC LIMIT 200').all()
      : this.db
          .prepare(
            'SELECT * FROM capability_grants WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 200',
          )
          .all()) as unknown as CapabilityGrantRow[];
    return rows.map(capabilityGrantRowToRecord);
  }

  getCapabilityGrantById(id: string): CapabilityGrant | null {
    const row = this.db.prepare('SELECT * FROM capability_grants WHERE id = ?').get(id) as
      CapabilityGrantRow | undefined;
    return row ? capabilityGrantRowToRecord(row) : null;
  }

  revokeCapabilityGrant(id: string, actor: string, nowMs = Date.now()): CapabilityGrant {
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTx(this.db, () => {
      const row = this.db.prepare('SELECT * FROM capability_grants WHERE id = ?').get(id) as
        CapabilityGrantRow | undefined;
      if (!row) throw new AiloraError('ERR_NOT_FOUND', `Capability grant "${id}" not found`);
      if (!row.revoked_at) {
        this.db
          .prepare('UPDATE capability_grants SET revoked_at = ?, updated_at = ? WHERE id = ?')
          .run(nowIso, nowIso, id);
        appendAuditLog(this.db, {
          actor,
          plane: 'approval',
          action: 'capability_grant.revoked',
          targetRef: id,
          metadata: {
            connector: row.connector,
            destination: row.destination,
            use_case: row.use_case,
          },
          timestamp: nowIso,
        });
        appendEventLog(this.db, {
          eventType: 'settings.updated',
          entityType: 'capability_grant',
          entityId: id,
          payload: { capability_grant_id: id, revoked: true },
          createdAt: nowIso,
        });
      }
      const updated = this.db
        .prepare('SELECT * FROM capability_grants WHERE id = ?')
        .get(id) as unknown as CapabilityGrantRow;
      return capabilityGrantRowToRecord(updated);
    });
  }

  /**
   * Atomically validates and records use of a capability-scope grant. Returns null when no
   * active grant matches or when the use case is a non-delegable safety red line.
   */
  consumeCapabilityGrant(request: {
    readonly connector: string;
    readonly destination: string;
    readonly use_case: string;
    readonly runId: string;
    readonly actor?: string | undefined;
    readonly nowMs?: number | undefined;
  }): CapabilityGrant | null {
    const connector = request.connector.trim().toLowerCase();
    const destination = request.destination.trim();
    const useCase = request.use_case.trim();
    let reversibleWriteTarget: BoundReversibleWriteGrantTarget | null = null;
    if (!PreapprovalStore.isGrantableCapabilityUseCase(useCase)) {
      if (!PreapprovalStore.isReversibleWriteGrantCandidate(useCase)) return null;
      reversibleWriteTarget = tryBindReversibleWriteGrantTarget(
        { connector, destination, use_case: useCase },
        this.reversibleWriteTargets,
      );
      if (!reversibleWriteTarget) return null;
    }
    const targetMetadata = reversibleWriteTarget
      ? {
          target_binding: {
            goal_id: reversibleWriteTarget.goal_id,
            relative_path: reversibleWriteTarget.relative_path,
          },
        }
      : {};
    const nowIso = new Date(request.nowMs ?? Date.now()).toISOString();
    return withImmediateTx(this.db, () => {
      const row = this.db
        .prepare(
          `SELECT * FROM capability_grants
           WHERE connector = ? AND destination = ? AND use_case = ? AND revoked_at IS NULL
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(connector, destination, useCase) as CapabilityGrantRow | undefined;
      if (!row) return null;
      const res = this.db
        .prepare(
          `UPDATE capability_grants
           SET use_count = use_count + 1, last_used_at = ?, updated_at = ?
           WHERE id = ? AND revoked_at IS NULL`,
        )
        .run(nowIso, nowIso, row.id);
      if (res.changes !== 1) return null;
      appendAuditLog(this.db, {
        actor: request.actor ?? 'system:approval-authorizer',
        plane: 'approval',
        action: 'capability_grant.used',
        targetRef: row.id,
        metadata: {
          run_id: request.runId,
          connector,
          destination,
          use_case: useCase,
          use_count: row.use_count + 1,
          ...targetMetadata,
        },
        timestamp: nowIso,
      });
      const updated = this.db
        .prepare('SELECT * FROM capability_grants WHERE id = ?')
        .get(row.id) as unknown as CapabilityGrantRow;
      return capabilityGrantRowToRecord(updated);
    });
  }

  /**
   * Payments require both a bound pre-approval range and a fresh per-action `once` approval;
   * this helper only verifies the pre-approval half and reports whether fresh confirmation applies.
   */
  assertPaymentPreapproval(
    request: PreapprovalMatchRequest & { readonly preapprovalId?: string | undefined },
  ): { readonly preapproval: ApprovalPreapproval; readonly freshApprovalRequired: boolean } {
    const normalized = {
      ...request,
      connector: request.connector.trim().toLowerCase(),
      use_case: request.use_case.trim(),
    };
    if (request.preapprovalId) {
      const exact = this.getById(request.preapprovalId);
      if (
        !exact ||
        exact.revoked_at ||
        Date.parse(exact.expires_at) <= (request.nowMs ?? Date.now()) ||
        exact.connector !== normalized.connector ||
        exact.destination !== normalized.destination ||
        exact.use_case !== normalized.use_case ||
        (exact.merchant &&
          (!request.merchant ||
            exact.merchant.toLowerCase() !== request.merchant.trim().toLowerCase())) ||
        (exact.max_amount_usd !== null &&
          (request.amountUsd === undefined || request.amountUsd > exact.max_amount_usd))
      ) {
        throw new AiloraError(
          'ERR_APPROVAL_MISMATCH',
          'Pre-approval does not cover the requested merchant/amount/scope',
        );
      }
      return {
        preapproval: exact,
        freshApprovalRequired: PreapprovalStore.isPaymentUseCase(normalized.use_case),
      };
    }
    const matched = this.findMatch(normalized);
    if (!matched) {
      throw new AiloraError(
        'ERR_APPROVAL_REQUIRED',
        'Payment/purchase requires a range-bound pre-approval (merchant, amount, scope)',
        { details: { preapproval_required: true } },
      );
    }
    return {
      preapproval: matched,
      freshApprovalRequired: PreapprovalStore.isPaymentUseCase(normalized.use_case),
    };
  }
}

interface BrowserSessionGrantRow {
  id: string;
  run_id: string;
  site: string;
  action_class: BrowserSessionActionClass;
  source_approval_id: string | null;
  granted_by_device_id: string | null;
  created_at: string;
  revoked_at: string | null;
  expires_at?: string | null;
}

const BROWSER_SESSION_GRANT_TTL_MS = 24 * 60 * 60 * 1000;

function normalizeBrowserSessionSite(site: string): string | null {
  const trimmed = site.trim();
  if (!trimmed || trimmed.includes('*') || /\s/.test(trimmed)) return null;
  return normalizeOrigin(trimmed, { assumeHttps: true });
}

function browserSessionGrantRowToRecord(row: BrowserSessionGrantRow): BrowserSessionGrant {
  return BrowserSessionGrantSchema.parse({
    id: row.id,
    run_id: row.run_id,
    site: normalizeBrowserSessionSite(row.site) ?? row.site,
    action_class: row.action_class,
    source_approval_id: row.source_approval_id,
    granted_by_device_id: row.granted_by_device_id,
    created_at: row.created_at,
    revoked_at: row.revoked_at,
    expires_at: row.expires_at ?? null,
  });
}

export interface BrowserSessionGrantInput {
  readonly runId: string;
  readonly site: string;
  readonly useCase: string;
  readonly sourceApprovalId?: string | null | undefined;
  readonly actorDeviceId?: string | null | undefined;
  readonly nowMs?: number | undefined;
}

/**
 * ADR-0046: session-scoped browser authorization (`run_id + site + action_class`). Only benign
 * click/type use cases are grantable; red-line send/delete/payment intents never reach this
 * store. The table has no `use_count`; consumption audits are emitted by `useBrowserSessionGrant`.
 */
export class BrowserSessionGrantStore {
  constructor(private readonly db: DatabaseSync) {}

  create(input: BrowserSessionGrantInput): BrowserSessionGrant {
    const runId = input.runId.trim();
    const site = normalizeBrowserSessionSite(input.site);
    const useCase = input.useCase.trim();
    if (!runId || !site) {
      throw new AiloraError('ERR_VALIDATION', 'Browser session grant requires run_id and site');
    }
    if (!PreapprovalStore.isBrowserSessionGrantableUseCase(useCase)) {
      throw new AiloraError(
        'ERR_APPROVAL_HIGH_RISK_SCOPE',
        'Only benign browser click/type actions can be remembered for a session',
      );
    }
    if (input.site.includes('*') || /\s/.test(input.site.trim())) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Browser session grant site must be an exact origin without wildcards',
      );
    }
    const actionClass: BrowserSessionActionClass = useCase === 'browser_click' ? 'click' : 'type';
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + BROWSER_SESSION_GRANT_TTL_MS).toISOString();
    return withImmediateTx(this.db, () => {
      const existing = this.db
        .prepare(
          `SELECT * FROM browser_session_grants
           WHERE run_id = ? AND site = ? AND action_class = ? AND revoked_at IS NULL
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(runId, site, actionClass) as BrowserSessionGrantRow | undefined;
      if (existing) {
        this.db
          .prepare(
            `UPDATE browser_session_grants
             SET source_approval_id = COALESCE(source_approval_id, ?),
                 granted_by_device_id = COALESCE(granted_by_device_id, ?),
                 expires_at = CASE
                   WHEN expires_at IS NULL OR expires_at <= ? THEN ?
                   ELSE expires_at
                 END
             WHERE id = ?`,
          )
          .run(
            input.sourceApprovalId ?? null,
            input.actorDeviceId ?? null,
            nowIso,
            expiresIso,
            existing.id,
          );
        return browserSessionGrantRowToRecord(
          this.db
            .prepare('SELECT * FROM browser_session_grants WHERE id = ?')
            .get(existing.id) as unknown as BrowserSessionGrantRow,
        );
      }
      const id = `bsg_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO browser_session_grants (
             id, run_id, site, action_class, source_approval_id, granted_by_device_id,
             created_at, revoked_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          id,
          runId,
          site,
          actionClass,
          input.sourceApprovalId ?? null,
          input.actorDeviceId ?? null,
          nowIso,
          expiresIso,
        );
      appendAuditLog(this.db, {
        actor: input.actorDeviceId ?? 'system:approval-gate',
        plane: 'approval',
        action: 'browser.session_grant.created',
        targetRef: id,
        metadata: {
          run_id: runId,
          site,
          action_class: actionClass,
          source_approval_id: input.sourceApprovalId ?? null,
        },
        timestamp: nowIso,
      });
      return browserSessionGrantRowToRecord(
        this.db
          .prepare('SELECT * FROM browser_session_grants WHERE id = ?')
          .get(id) as unknown as BrowserSessionGrantRow,
      );
    });
  }

  listActive(nowMs = Date.now()): readonly BrowserSessionGrant[] {
    const nowIso = new Date(nowMs).toISOString();
    const rows = this.db
      .prepare(
        `SELECT g.* FROM browser_session_grants g
         LEFT JOIN runs r ON r.id = g.run_id
         WHERE g.revoked_at IS NULL
           AND g.expires_at IS NOT NULL AND g.expires_at > ?
           AND (r.status IS NULL OR r.status NOT IN ('completed', 'failed', 'escalated', 'cancelled'))
         ORDER BY g.created_at DESC LIMIT 200`,
      )
      .all(nowIso) as unknown as BrowserSessionGrantRow[];
    return rows.map(browserSessionGrantRowToRecord);
  }

  findActive(input: {
    readonly runId: string;
    readonly site: string;
    readonly actionClass: BrowserSessionActionClass;
    readonly nowMs?: number | undefined;
  }): BrowserSessionGrant | null {
    const site = normalizeBrowserSessionSite(input.site);
    if (!site) return null;
    const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
    const row = this.db
      .prepare(
        `SELECT g.* FROM browser_session_grants g
         LEFT JOIN runs r ON r.id = g.run_id
         WHERE g.run_id = ? AND g.site = ? AND g.action_class = ? AND g.revoked_at IS NULL
           AND g.expires_at IS NOT NULL AND g.expires_at > ?
           AND (r.status IS NULL OR r.status NOT IN ('completed', 'failed', 'escalated', 'cancelled'))
         ORDER BY g.created_at DESC LIMIT 1`,
      )
      .get(input.runId.trim(), site, input.actionClass, nowIso) as
      BrowserSessionGrantRow | undefined;
    return row ? browserSessionGrantRowToRecord(row) : null;
  }

  useActive(input: {
    readonly runId: string;
    readonly site: string;
    readonly actionClass: BrowserSessionActionClass;
    readonly actor?: string | undefined;
    readonly nowMs?: number | undefined;
  }): BrowserSessionGrant | null {
    const grant = this.findActive(input);
    if (!grant) return null;
    const nowIso = new Date(input.nowMs ?? Date.now()).toISOString();
    appendAuditLog(this.db, {
      actor: input.actor ?? 'system:browser-session-manager',
      plane: 'approval',
      action: 'browser.session_grant.used',
      targetRef: grant.id,
      metadata: {
        run_id: grant.run_id,
        site: grant.site,
        action_class: grant.action_class,
      },
      timestamp: nowIso,
    });
    return grant;
  }

  revoke(id: string, actor: string, nowMs = Date.now()): BrowserSessionGrant {
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTx(this.db, () => {
      const row = this.db.prepare('SELECT * FROM browser_session_grants WHERE id = ?').get(id) as
        BrowserSessionGrantRow | undefined;
      if (!row) throw new AiloraError('ERR_NOT_FOUND', `Browser session grant "${id}" not found`);
      if (!row.revoked_at) {
        this.db
          .prepare('UPDATE browser_session_grants SET revoked_at = ? WHERE id = ?')
          .run(nowIso, id);
        appendAuditLog(this.db, {
          actor,
          plane: 'approval',
          action: 'browser.session_grant.revoked',
          targetRef: id,
          metadata: { run_id: row.run_id, site: row.site, action_class: row.action_class },
          timestamp: nowIso,
        });
      }
      return browserSessionGrantRowToRecord(
        this.db
          .prepare('SELECT * FROM browser_session_grants WHERE id = ?')
          .get(id) as unknown as BrowserSessionGrantRow,
      );
    });
  }
}
