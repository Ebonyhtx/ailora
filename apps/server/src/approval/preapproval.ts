import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  ApprovalPreapprovalCreateSchema,
  ApprovalPreapprovalSchema,
  type ApprovalPreapproval,
  type ApprovalPreapprovalCreate,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';

const MAX_GENERAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_PAYMENT_PREAPPROVAL_TTL_MS = 15 * 60 * 1000;

const PAYMENT_USE_CASE_RE = /(?:payment|purchase|checkout|pay\b|buy\b)/i;
const NON_DELEGABLE_USE_CASE_RE =
  /(?:payment|purchase|checkout|(?:^|_)(?:pay|buy|drop|post)(?:_|$)|delete|destroy|wipe|truncate|send|email|message|sms|publish|tweet)/i;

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
  constructor(private readonly db: DatabaseSync) {}

  static isPaymentUseCase(useCase: string): boolean {
    return PAYMENT_USE_CASE_RE.test(useCase);
  }

  /** Safety red lines never auto-execute from a scoped routine pre-approval. */
  static isNonDelegableUseCase(useCase: string): boolean {
    return NON_DELEGABLE_USE_CASE_RE.test(useCase);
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
