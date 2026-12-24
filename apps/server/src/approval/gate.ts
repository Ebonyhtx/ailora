import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  ApprovalContextSchema,
  ApprovalDecisionInputSchema,
  isApprovalGrantActiveForRequest,
  isScopePermittedForRisk,
  type ApprovalDecisionInput,
  type ApprovalRecord,
  type ApprovalScope,
  type ApprovalStatus,
  type AutonomyGrantSpec,
  type AutonomyOffer,
  type RiskTier,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTxIfNeeded } from '../db/index.js';
import { AutonomyGrantStore } from './autonomy-grants.js';
import { findOfferById } from './autonomy-offers.js';

const DEFAULT_PENDING_TTL_MS = 15 * 60 * 1000;

interface ApprovalRow {
  id: string;
  run_id: string;
  card_message_id: string;
  idempotency_key: string | null;
  connector: string;
  destination: string;
  use_case: string;
  impact_summary: string;
  script_preview: string | null;
  scope: ApprovalScope;
  risk_tier: RiskTier;
  biometric_verified: number;
  status: ApprovalStatus;
  expires_at: string | null;
  consumed_at: string | null;
  granted_by_device_id: string | null;
  decided_at: string | null;
  created_at: string;
  checkpoint_id?: string | null | undefined;
  spend_fingerprint?: string | null | undefined;
  dismissed_at?: string | null | undefined;
  dismissed_by_device_id?: string | null | undefined;
  reissued_from_approval_id?: string | null | undefined;
  context_json?: string | null | undefined;
}

export function parseApprovalActionContext(
  raw: string | null | undefined,
): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = ApprovalContextSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    return parsed.data.action_context;
  } catch {
    return undefined;
  }
}

export function parseApprovalOffers(raw: string | null | undefined): AutonomyOffer[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = ApprovalContextSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    return parsed.data.autonomy_offers.length > 0 ? parsed.data.autonomy_offers : undefined;
  } catch {
    return undefined;
  }
}

function rowToRecord(row: ApprovalRow): ApprovalRecord {
  const autonomyOffers = parseApprovalOffers(row.context_json);
  return {
    id: row.id,
    run_id: row.run_id,
    step_id: null,
    connector: row.connector,
    destination: row.destination,
    use_case: row.use_case,
    scope: row.scope,
    risk_tier: row.risk_tier,
    status: row.status,
    impact_summary: row.impact_summary,
    script_preview: row.script_preview,
    granted_by_device_id: row.granted_by_device_id,
    expires_at: row.expires_at,
    consumed_at: row.consumed_at,
    created_at: row.created_at,
    decided_at: row.decided_at,
    checkpoint_id: row.checkpoint_id ?? null,
    spend_fingerprint: row.spend_fingerprint ?? null,
    dismissed_at: row.dismissed_at ?? null,
    dismissed_by_device_id: row.dismissed_by_device_id ?? null,
    reissued_from_approval_id: row.reissued_from_approval_id ?? null,
    ...(autonomyOffers ? { autonomy_offers: autonomyOffers } : {}),
  };
}

export interface CreateApprovalInput {
  readonly runId: string;
  readonly cardMessageId: string;
  readonly idempotencyKey?: string | undefined;
  readonly connector: string;
  readonly destination: string;
  readonly useCase: string;
  readonly impactSummary: string;
  readonly scriptPreview?: string | null | undefined;
  readonly scope?: ApprovalScope | undefined;
  readonly riskTier: RiskTier;
  readonly expiresAt?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly checkpointId?: string | null | undefined;
  readonly spendFingerprint?: string | null | undefined;
  readonly reissuedFromApprovalId?: string | null | undefined;
  readonly autonomyOffers?: readonly AutonomyOffer[] | undefined;
  readonly actionContext?: Record<string, unknown> | undefined;
}

export interface VerifyGrantRequest {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly run_id: string;
  readonly runner_permission_request_id?: string | undefined;
  readonly risk_tier?: RiskTier | undefined;
  readonly actor?: string | undefined;
  readonly nowMs?: number | undefined;
}

export interface DecideApprovalOptions {
  readonly nowMs?: number | undefined;
  /** Server-mapped legacy remember grant created inside the same transaction as the decision. */
  readonly legacyGrant?:
    | {
        readonly spec: AutonomyGrantSpec;
        readonly expiresAt: string | null;
        readonly maxActions: number | null;
      }
    | undefined;
  /** Runs inside the decision's BEGIN IMMEDIATE transaction after status/audit/events update. */
  readonly afterDecisionInTx?:
    | ((
        record: ApprovalRecord,
        context: { readonly nowIso: string; readonly previousStatus: ApprovalStatus },
      ) => void)
    | undefined;
}

/**
 * Out-of-band fail-closed Approval Gateway (`docs/07` Section 2.2).
 */
export class ApprovalGate {
  constructor(private readonly db: DatabaseSync) {}

  /** Shared database handle for transaction-composed approval/checkpoint gateways. */
  getDatabase(): DatabaseSync {
    return this.db;
  }

  /** Runs a multi-table approval mutation atomically inside one BEGIN IMMEDIATE transaction. */
  transaction<T>(fn: () => T): T {
    return withImmediateTxIfNeeded(this.db, fn);
  }

  getById(id: string): ApprovalRecord | null {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as
      ApprovalRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  private syncApprovalCardMessage(
    cardMessageId: string,
    status: ApprovalStatus,
    decidedAtIso: string | null,
  ): void {
    const row = this.db
      .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
      .get(cardMessageId) as { content_json: string } | undefined;
    if (!row) return;
    try {
      const parsed = JSON.parse(row.content_json) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const obj = parsed as Record<string, unknown>;
      if (obj['kind'] !== 'approval') return;
      const next = {
        ...obj,
        status,
        approval_status: status,
        decided_at: decidedAtIso,
      };
      this.db
        .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
        .run(JSON.stringify(next), cardMessageId);
      this.db
        .prepare(
          `UPDATE interaction_cards
           SET status = 'answered', resolved_at = COALESCE(resolved_at, ?), updated_at = ?
           WHERE message_id = ? AND card_kind = 'approval'`,
        )
        .run(decidedAtIso, decidedAtIso, cardMessageId);
    } catch {
      // Malformed legacy card payloads are left untouched.
    }
  }

  /**
   * Finds the latest active, unconsumed approved grant for an exact action tuple on a run.
   * Used when a suspended worker resumes after an out-of-band approval decision.
   */
  findActiveApprovalForRun(request: VerifyGrantRequest): ApprovalRecord | null {
    const nowMs = request.nowMs ?? Date.now();
    const rows = this.db
      .prepare(
        `SELECT * FROM approvals
         WHERE run_id = ? AND connector = ? AND destination = ? AND use_case = ?
           AND status = 'approved'
         ORDER BY decided_at DESC, created_at DESC LIMIT 10`,
      )
      .all(
        request.run_id,
        request.connector,
        request.destination,
        request.use_case,
      ) as unknown as ApprovalRow[];
    for (const row of rows) {
      const record = rowToRecord(row);
      if (request.risk_tier === 'high' && record.risk_tier !== 'high') continue;
      // Old run/always approvals are history only (ADR-0083): future actions are authorized
      // by autonomy grants, never by reusing a standing approval row.
      if (
        !isApprovalGrantActiveForRequest(record, {
          connector: request.connector,
          destination: request.destination,
          use_case: request.use_case,
          run_id: request.run_id,
          nowMs,
        })
      ) {
        continue;
      }
      if (request.runner_permission_request_id) {
        const action = parseApprovalActionContext(row.context_json);
        if (action?.['runner_permission_request_id'] !== request.runner_permission_request_id) {
          continue;
        }
      }
      return record;
    }
    return null;
  }

  private requireRowById(id: string): ApprovalRow {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as
      ApprovalRow | undefined;
    if (!row) {
      throw new AiloraError('ERR_TX_INVARIANT', `Expected approval row "${id}" after write`);
    }
    return row;
  }

  createPendingApproval(input: CreateApprovalInput): ApprovalRecord {
    const scope: ApprovalScope = 'once';
    if (input.scope !== undefined && input.scope !== 'once') {
      throw new AiloraError(
        'ERR_APPROVAL_HIGH_RISK_SCOPE',
        'New approval records are single-use; future scope is granted only through server offers',
      );
    }
    if (!isScopePermittedForRisk(input.riskTier, scope)) {
      throw new AiloraError(
        'ERR_APPROVAL_HIGH_RISK_SCOPE',
        'High-risk actions strictly permit "once" approval scope only',
      );
    }
    const offers = input.autonomyOffers ?? [];
    if (input.riskTier === 'high' && offers.length > 0) {
      throw new AiloraError(
        'ERR_APPROVAL_HIGH_RISK_SCOPE',
        'High-risk approvals cannot offer long-lived autonomy grants',
      );
    }
    const context =
      offers.length > 0 || input.actionContext
        ? ApprovalContextSchema.parse({
            schema_version: 1,
            autonomy_offers: [...offers],
            ...(input.actionContext ? { action_context: input.actionContext } : {}),
          })
        : null;

    if (input.destination.includes('*')) {
      throw new AiloraError(
        'ERR_APPROVAL_MISMATCH',
        'Approval destinations cannot contain wildcards',
      );
    }

    const nowMs = input.nowMs ?? Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = input.expiresAt ?? new Date(nowMs + DEFAULT_PENDING_TTL_MS).toISOString();
    if (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= nowMs) {
      throw new AiloraError('ERR_VALIDATION', 'Approval expires_at must be a future timestamp');
    }

    return withImmediateTxIfNeeded(this.db, () => {
      if (input.idempotencyKey) {
        const existing = this.db
          .prepare('SELECT * FROM approvals WHERE idempotency_key = ?')
          .get(input.idempotencyKey) as ApprovalRow | undefined;
        if (existing) {
          return rowToRecord(existing);
        }
      }

      const id = `apr_${randomUUID()}`;
      this.db
        .prepare(
          `INSERT INTO approvals (
             id, run_id, card_message_id, idempotency_key,
             connector, destination, use_case, impact_summary, script_preview,
             scope, risk_tier, biometric_verified, status, expires_at, created_at,
             checkpoint_id, spend_fingerprint, reissued_from_approval_id, context_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.runId,
          input.cardMessageId,
          input.idempotencyKey ?? null,
          input.connector,
          input.destination,
          input.useCase,
          input.impactSummary,
          input.scriptPreview ?? null,
          scope,
          input.riskTier,
          expiresAt,
          createdAt,
          input.checkpointId ?? null,
          input.spendFingerprint ?? null,
          input.reissuedFromApprovalId ?? null,
          context ? JSON.stringify(context) : null,
        );

      appendAuditLog(this.db, {
        actor: 'system:approval-gate',
        plane: 'approval',
        action: 'approval.created',
        targetRef: id,
        metadata: {
          run_id: input.runId,
          connector: input.connector,
          destination: input.destination,
          use_case: input.useCase,
          risk_tier: input.riskTier,
          scope,
          ...(input.checkpointId ? { checkpoint_id: input.checkpointId } : {}),
          ...(input.reissuedFromApprovalId
            ? { reissued_from_approval_id: input.reissuedFromApprovalId }
            : {}),
          ...(offers.length > 0
            ? { autonomy_offer_ids: offers.map((offer) => offer.offer_id) }
            : {}),
        },
        timestamp: createdAt,
      });

      appendEventLog(this.db, {
        eventType: 'capsule.updated',
        entityType: 'approval',
        entityId: id,
        payload: {
          approval_id: id,
          status: 'pending',
          risk_tier: input.riskTier,
        },
        createdAt,
      });

      const created = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as
        ApprovalRow | undefined;
      if (!created) {
        throw new AiloraError('ERR_TX_INVARIANT', 'Failed to reload created approval');
      }
      return rowToRecord(created);
    });
  }

  decideApproval(
    approvalId: string,
    rawInput: ApprovalDecisionInput,
    options: DecideApprovalOptions = {},
  ): ApprovalRecord {
    const parsedInput = ApprovalDecisionInputSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      throw new AiloraError('ERR_VALIDATION', 'Invalid approval decision payload', {
        details: { issues: parsedInput.error.issues },
      });
    }
    const input = parsedInput.data;
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const requestedOfferId = input.remember_offer_id;
    if ((requestedOfferId || options.legacyGrant) && input.decision !== 'approve') {
      throw new AiloraError('ERR_VALIDATION', 'A remember option requires an approve decision');
    }
    if (requestedOfferId && options.legacyGrant) {
      throw new AiloraError(
        'ERR_VALIDATION',
        'Only one remember option may be combined in a single approval decision',
      );
    }
    if (input.scope !== undefined && input.scope !== 'once') {
      throw new AiloraError(
        'ERR_APPROVAL_HIGH_RISK_SCOPE',
        'New approval decisions are single-use; use a server offer for future permissions',
      );
    }

    const outcome = withImmediateTxIfNeeded(
      this.db,
      ():
        | { readonly expired: true; readonly record: ApprovalRecord }
        | { readonly expired: false; readonly record: ApprovalRecord } => {
        const existing = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId) as
          ApprovalRow | undefined;
        if (!existing) {
          throw new AiloraError('ERR_NOT_FOUND', `Approval "${approvalId}" not found`);
        }
        if (existing.status !== 'pending') {
          throw new AiloraError(
            'ERR_CONFLICT',
            `Approval "${approvalId}" is already ${existing.status}`,
          );
        }

        if (existing.expires_at !== null && nowMs >= Date.parse(existing.expires_at)) {
          this.db
            .prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ?")
            .run(nowIso, approvalId);
          this.syncApprovalCardMessage(existing.card_message_id, 'expired', nowIso);

          appendAuditLog(this.db, {
            actor: input.decided_by_device_id,
            plane: 'approval',
            action: 'approval.expired',
            targetRef: approvalId,
            metadata: { expires_at: existing.expires_at },
            timestamp: nowIso,
          });

          appendEventLog(this.db, {
            eventType: 'card.updated',
            entityType: 'message',
            entityId: existing.card_message_id,
            payload: { state: 'resolved', approval_status: 'expired', approval_id: approvalId },
            createdAt: nowIso,
          });

          appendEventLog(this.db, {
            eventType: 'capsule.updated',
            entityType: 'approval',
            entityId: approvalId,
            payload: { approval_id: approvalId, status: 'expired' },
            createdAt: nowIso,
          });

          return { expired: true, record: rowToRecord(this.requireRowById(approvalId)) };
        }

        const effectiveScope: ApprovalScope = 'once';
        let selectedOffer: AutonomyOffer | null = null;
        if (requestedOfferId) {
          if (existing.risk_tier === 'high') {
            throw new AiloraError(
              'ERR_APPROVAL_HIGH_RISK_SCOPE',
              'High-risk actions always require a fresh once confirmation',
            );
          }
          const offers = parseApprovalOffers(existing.context_json) ?? [];
          selectedOffer = findOfferById(offers, requestedOfferId);
          if (!selectedOffer) {
            throw new AiloraError(
              'ERR_VALIDATION',
              'The selected offer does not belong to this approval',
            );
          }
          if (selectedOffer.expires_at !== null && nowMs >= Date.parse(selectedOffer.expires_at)) {
            throw new AiloraError('ERR_APPROVAL_EXPIRED', 'The selected offer has expired');
          }
        }
        if (options.legacyGrant && existing.risk_tier === 'high') {
          throw new AiloraError(
            'ERR_APPROVAL_HIGH_RISK_SCOPE',
            'High-risk actions always require a fresh once confirmation',
          );
        }
        if (input.decision === 'approve') {
          if (!isScopePermittedForRisk(existing.risk_tier, effectiveScope)) {
            throw new AiloraError(
              'ERR_APPROVAL_HIGH_RISK_SCOPE',
              'High-risk approvals strictly permit "once" scope only',
            );
          }
        }

        const nextStatus: ApprovalStatus = input.decision === 'approve' ? 'approved' : 'denied';

        // ADR-0069: the legacy biometric_verified column is read-only history. Client-supplied
        // booleans are never trusted, and every new decision resets the column to 0.
        this.db
          .prepare(
            `UPDATE approvals
             SET status = ?, scope = ?, biometric_verified = 0, granted_by_device_id = ?, decided_at = ?
             WHERE id = ?`,
          )
          .run(nextStatus, effectiveScope, input.decided_by_device_id, nowIso, approvalId);
        this.syncApprovalCardMessage(existing.card_message_id, nextStatus, nowIso);

        appendAuditLog(this.db, {
          actor: input.decided_by_device_id,
          plane: 'approval',
          action: `approval.${nextStatus}`,
          targetRef: approvalId,
          metadata: {
            run_id: existing.run_id,
            scope: effectiveScope,
            risk_tier: existing.risk_tier,
          },
          timestamp: nowIso,
        });

        appendEventLog(this.db, {
          eventType: 'card.updated',
          entityType: 'message',
          entityId: existing.card_message_id,
          payload: { state: 'resolved', approval_status: nextStatus, approval_id: approvalId },
          createdAt: nowIso,
        });

        appendEventLog(this.db, {
          eventType: 'capsule.updated',
          entityType: 'approval',
          entityId: approvalId,
          payload: { approval_id: approvalId, status: nextStatus },
          createdAt: nowIso,
        });

        if (selectedOffer) {
          new AutonomyGrantStore(this.db).createGrantFromOffer({
            offer: selectedOffer,
            sourceKind: 'approval_remember',
            sourceRef: approvalId,
            actorDeviceId: input.decided_by_device_id,
            nowMs,
          });
        } else if (options.legacyGrant) {
          new AutonomyGrantStore(this.db).createGrant({
            spec: options.legacyGrant.spec,
            sourceKind: 'approval_remember',
            sourceRef: approvalId,
            actorDeviceId: input.decided_by_device_id,
            nowMs,
            expiresAt: options.legacyGrant.expiresAt,
            maxActions: options.legacyGrant.maxActions,
          });
        }
        const record = rowToRecord(this.requireRowById(approvalId));
        options.afterDecisionInTx?.(record, {
          nowIso,
          previousStatus: existing.status,
        });
        return { expired: false, record };
      },
    );

    if (outcome.expired) {
      throw new AiloraError('ERR_APPROVAL_EXPIRED', `Approval "${approvalId}" has expired`);
    }
    return outcome.record;
  }

  /**
   * Validates a once approval against the exact action tuple WITHOUT consuming it. Expired
   * rows are marked/audited exactly like `verifyAndConsumeGrant` so a deferred pre-authorization
   * keeps the same error codes and expiry side effects while waiting for the action outcome.
   */
  validateOnceApproval(approvalId: string, request: VerifyGrantRequest): ApprovalRecord {
    const nowMs = request.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const checked = withImmediateTxIfNeeded(this.db, () =>
      this.validateOnceApprovalInTx(approvalId, request, nowMs, nowIso),
    );
    if (checked.status === 'expired') {
      throw new AiloraError('ERR_APPROVAL_EXPIRED', checked.message);
    }
    return checked.record;
  }

  private validateOnceApprovalInTx(
    approvalId: string,
    request: VerifyGrantRequest,
    nowMs: number,
    nowIso: string,
  ):
    | { readonly status: 'ok'; readonly record: ApprovalRecord }
    | { readonly status: 'expired'; readonly message: string } {
    const existing = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId) as
      ApprovalRow | undefined;
    if (!existing) {
      throw new AiloraError('ERR_APPROVAL_REQUIRED', `Approval "${approvalId}" not found`);
    }

    const record = rowToRecord(existing);

    if (record.expires_at !== null && nowMs >= Date.parse(record.expires_at)) {
      if (record.status === 'pending' || record.status === 'approved') {
        this.db.prepare("UPDATE approvals SET status = 'expired' WHERE id = ?").run(approvalId);
        this.syncApprovalCardMessage(existing.card_message_id, 'expired', nowIso);
        appendAuditLog(this.db, {
          actor: request.actor ?? 'system:capability',
          plane: 'approval',
          action: 'approval.expired',
          targetRef: approvalId,
          metadata: { expires_at: record.expires_at },
          timestamp: nowIso,
        });
      }
      return { status: 'expired', message: `Approval "${approvalId}" has expired` };
    }

    if (record.status === 'expired') {
      return { status: 'expired', message: `Approval "${approvalId}" is expired` };
    }
    if (record.status === 'pending') {
      throw new AiloraError('ERR_APPROVAL_REQUIRED', `Approval "${approvalId}" is still pending`);
    }
    if (record.status === 'denied') {
      throw new AiloraError('ERR_APPROVAL_DENIED', `Approval "${approvalId}" was denied`, {
        details: { reason_code: 'approval_invalid', approval_id: approvalId },
      });
    }
    if (record.scope !== 'once') {
      throw new AiloraError(
        'ERR_APPROVAL_MISMATCH',
        'Legacy run/always approvals are history only; use a server-offered autonomy grant',
      );
    }

    if (
      record.connector !== request.connector ||
      record.destination !== request.destination ||
      record.use_case !== request.use_case ||
      record.run_id !== request.run_id
    ) {
      throw new AiloraError(
        'ERR_APPROVAL_MISMATCH',
        'Approval 4-tuple does not match requested capability action',
      );
    }
    if (request.risk_tier === 'high' && record.risk_tier !== 'high') {
      throw new AiloraError(
        'ERR_APPROVAL_MISMATCH',
        'High-risk actions require a high-risk once-only approval',
      );
    }
    if (request.runner_permission_request_id) {
      const action = parseApprovalActionContext(existing.context_json);
      if (action?.['runner_permission_request_id'] !== request.runner_permission_request_id) {
        throw new AiloraError(
          'ERR_APPROVAL_MISMATCH',
          'Approval does not match the structured runner permission request',
        );
      }
    }

    if (
      !isApprovalGrantActiveForRequest(record, {
        connector: request.connector,
        destination: request.destination,
        use_case: request.use_case,
        run_id: request.run_id,
        nowMs,
      })
    ) {
      throw new AiloraError(
        'ERR_APPROVAL_DENIED',
        `Approval "${approvalId}" is no longer valid (consumed or inactive)`,
        { details: { reason_code: 'approval_invalid', approval_id: approvalId } },
      );
    }
    return { status: 'ok', record };
  }

  /**
   * Fail-closed 4-tuple verification and atomic single-use grant consumption inside `BEGIN IMMEDIATE`.
   */
  verifyAndConsumeGrant(approvalId: string, request: VerifyGrantRequest): ApprovalRecord {
    const nowMs = request.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const result = withImmediateTxIfNeeded(
      this.db,
      ():
        | { readonly status: 'ok'; readonly record: ApprovalRecord }
        | {
            readonly status: 'error';
            readonly code: 'ERR_APPROVAL_EXPIRED';
            readonly message: string;
          } => {
        const checked = this.validateOnceApprovalInTx(approvalId, request, nowMs, nowIso);
        if (checked.status === 'expired') {
          return {
            status: 'error',
            code: 'ERR_APPROVAL_EXPIRED',
            message: checked.message,
          };
        }

        const updateRes = this.db
          .prepare(
            `UPDATE approvals
             SET consumed_at = ?
             WHERE id = ? AND status = 'approved' AND consumed_at IS NULL AND scope = 'once'`,
          )
          .run(nowIso, approvalId);
        if (updateRes.changes !== 1) {
          throw new AiloraError(
            'ERR_APPROVAL_DENIED',
            `Single-use approval "${approvalId}" already consumed`,
            { details: { reason_code: 'approval_invalid', approval_id: approvalId } },
          );
        }

        appendAuditLog(this.db, {
          actor: request.actor ?? 'system:capability',
          plane: 'approval',
          action: 'approval.consumed',
          targetRef: approvalId,
          metadata: {
            run_id: request.run_id,
            connector: request.connector,
            destination: request.destination,
            use_case: request.use_case,
            scope: checked.record.scope,
          },
          timestamp: nowIso,
        });

        return { status: 'ok', record: rowToRecord(this.requireRowById(approvalId)) };
      },
    );

    if (result.status === 'error') {
      throw new AiloraError(result.code, result.message);
    }
    return result.record;
  }

  /**
   * Legacy `run`/`always` approvals are history only (ADR-0083). Expire any active rows in
   * place, with one audit row each, so they can never be reused through an explicit approval_id.
   */
  expireLegacyScopedApprovals(
    actor: string,
    nowMs = Date.now(),
    reason = 'legacy_scope_history_only',
  ): number {
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT id, connector, destination, use_case, scope, status
           FROM approvals
           WHERE scope IN ('run', 'always') AND status IN ('pending', 'approved')
           ORDER BY created_at ASC`,
        )
        .all() as Array<{
        id: string;
        connector: string;
        destination: string;
        use_case: string;
        scope: string;
        status: string;
      }>;
      if (rows.length === 0) return 0;
      this.db
        .prepare(
          `UPDATE approvals
           SET status = 'expired', decided_at = COALESCE(decided_at, ?)
           WHERE scope IN ('run', 'always') AND status IN ('pending', 'approved')`,
        )
        .run(nowIso);
      for (const row of rows) {
        appendAuditLog(this.db, {
          actor,
          plane: 'approval',
          action: 'approval.legacy_scope_expired',
          targetRef: row.id,
          metadata: {
            connector: row.connector,
            destination: row.destination,
            use_case: row.use_case,
            scope: row.scope,
            previous_status: row.status,
            reason,
          },
          timestamp: nowIso,
        });
      }
      return rows.length;
    });
  }

  /**
   * Fails closed any stale pending approvals past their TTL and dismisses active slips into Ledger.
   */
  expireStaleApprovals(nowMs = Date.now()): number {
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const stale = this.db
        .prepare(
          `SELECT id, card_message_id, expires_at, status
           FROM approvals
           WHERE (status = 'pending'
                  OR (status = 'approved' AND scope = 'once' AND consumed_at IS NULL))
             AND expires_at IS NOT NULL`,
        )
        .all() as Array<{
        id: string;
        card_message_id: string;
        expires_at: string;
        status: string;
      }>;

      let count = 0;
      for (const row of stale) {
        if (nowMs < Date.parse(row.expires_at)) {
          continue;
        }
        this.db
          .prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE id = ?")
          .run(nowIso, row.id);
        this.syncApprovalCardMessage(row.card_message_id, 'expired', nowIso);
        appendAuditLog(this.db, {
          actor: 'system:watchdog',
          plane: 'approval',
          action: 'approval.expired',
          targetRef: row.id,
          metadata: { expires_at: row.expires_at },
          timestamp: nowIso,
        });
        appendEventLog(this.db, {
          eventType: 'card.updated',
          entityType: 'message',
          entityId: row.card_message_id,
          payload: { state: 'resolved', approval_status: 'expired', approval_id: row.id },
          createdAt: nowIso,
        });
        count += 1;
      }
      return count;
    });
  }

  /**
   * Expires one pending/approved approval if its TTL elapsed. Returns true when it transitioned.
   */
  expireApproval(approvalId: string, actor = 'system:approval', nowMs = Date.now()): boolean {
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const existing = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId) as
        ApprovalRow | undefined;
      if (!existing) return false;
      if (existing.status !== 'pending' && existing.status !== 'approved') return false;
      if (!existing.expires_at || nowMs < Date.parse(existing.expires_at)) return false;
      const updated = this.db
        .prepare(
          `UPDATE approvals SET status = 'expired', decided_at = COALESCE(decided_at, ?)
           WHERE id = ? AND status IN ('pending', 'approved')`,
        )
        .run(nowIso, approvalId);
      if (Number(updated.changes) !== 1) return false;
      this.syncApprovalCardMessage(existing.card_message_id, 'expired', nowIso);
      appendAuditLog(this.db, {
        actor,
        plane: 'approval',
        action: 'approval.expired',
        targetRef: approvalId,
        metadata: { expires_at: existing.expires_at },
        timestamp: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'card.updated',
        entityType: 'message',
        entityId: existing.card_message_id,
        payload: { state: 'resolved', approval_status: 'expired', approval_id: approvalId },
        createdAt: nowIso,
      });
      return true;
    });
  }

  /**
   * Revokes an existing pending or active approved grant cleanly inside `BEGIN IMMEDIATE`.
   */
  revokeApproval(approvalId: string, actorDeviceId = 'user', nowMs = Date.now()): ApprovalRecord {
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const existing = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId) as
        ApprovalRow | undefined;
      if (!existing) {
        throw new AiloraError('ERR_NOT_FOUND', `Approval "${approvalId}" not found`);
      }

      if (existing.status === 'pending' || existing.status === 'approved') {
        this.db
          .prepare(
            `UPDATE approvals
             SET status = 'denied',
                 consumed_at = COALESCE(consumed_at, ?),
                 decided_at = COALESCE(decided_at, ?)
             WHERE id = ?`,
          )
          .run(nowIso, nowIso, approvalId);
        this.syncApprovalCardMessage(existing.card_message_id, 'denied', nowIso);

        appendAuditLog(this.db, {
          actor: actorDeviceId,
          plane: 'approval',
          action: 'approval.revoked',
          targetRef: approvalId,
          metadata: { previous_status: existing.status, scope: existing.scope },
          timestamp: nowIso,
        });

        appendEventLog(this.db, {
          eventType: 'card.updated',
          entityType: 'message',
          entityId: existing.card_message_id,
          payload: { state: 'resolved', approval_status: 'denied', approval_id: approvalId },
          createdAt: nowIso,
        });

        appendEventLog(this.db, {
          eventType: 'capsule.updated',
          entityType: 'approval',
          entityId: approvalId,
          payload: { approval_id: approvalId, status: 'denied' },
          createdAt: nowIso,
        });
      }

      return rowToRecord(this.requireRowById(approvalId));
    });
  }
}
