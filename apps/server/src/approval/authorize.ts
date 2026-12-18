import { randomUUID } from 'node:crypto';
import {
  AiloraError,
  type ApprovalPreapproval,
  type ApprovalRecord,
  type ApprovalScope,
  type CapabilityGrant,
  type RiskTier,
} from '@ailora/protocol';
import { withImmediateTx } from '../db/index.js';
import { CheckpointStore, isSpendLikeUseCase, type SpendActionFacts } from './checkpoints.js';
import type { ApprovalGate } from './gate.js';
import { PreapprovalStore, isOwnWorkspaceReversibleSandboxAction } from './preapproval.js';
import type { BoundReversibleWriteGrantTarget } from './reversible-write-grants.js';
import {
  normalizeSpendFacts,
  spendCheckpointRequiredError,
  spendPaymentExpiredError,
  type SpendPaymentContext,
} from './spend-gate.js';

export interface AuthorizedActionRequest {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly run_id: string;
  readonly approval_id?: string | undefined;
  readonly routine_id?: string | undefined;
  readonly permission_mode?: 'auto' | 'ask' | undefined;
  readonly risk_tier?: RiskTier | undefined;
  readonly impact_summary?: string | undefined;
  readonly script_preview?: string | undefined;
  readonly actor?: string | undefined;
  readonly nowMs?: number | undefined;
  /** Structured spend facts for the runtime spend hard gate (ADR-0050 D10/D12). */
  readonly spend?: SpendActionFacts | undefined;
}

export type AuthorizedActionSource =
  | {
      readonly mode: 'approval';
      readonly approval: ApprovalRecord;
      readonly spend_checkpoint_id?: string | undefined;
    }
  | { readonly mode: 'preapproval'; readonly preapproval: ApprovalPreapproval }
  | {
      readonly mode: 'capability_grant';
      readonly grant: CapabilityGrant;
      /** Exact goal-workspace binding for reversible-write grants (ADR-0067 E2-1 option A). */
      readonly reversible_write_target?: BoundReversibleWriteGrantTarget | undefined;
    }
  | { readonly mode: 'own_workspace'; readonly action_key: string };

export interface ActionAuthorizerOptions {
  readonly approvalGate: ApprovalGate;
  readonly preapprovalStore?: PreapprovalStore | undefined;
}

/**
 * Central fail-closed action authorization (`ADR-0031` + `ADR-0037`):
 * 1. Reversible sandbox actions inside the run's own `tasks/<run-id>/` workspace are
 *    allowed by default and never create approval cards or capability switches.
 * 2. An explicit approval id is verified and consumed (single-use for `once`).
 * 3. An already-approved out-of-band grant for this run tuple is consumed automatically
 *    when a suspended worker resumes.
 * 4. A revocable capability-scope grant for the exact non-delegable action tuple is consumed.
 *    Payments, permanent deletes, and external sends are never grantable this way.
 * 5. Only unattended routines in `auto` mode may consume a routine-bound, action-capped,
 *    revocable non-payment pre-approval.
 * 6. Otherwise throws `ERR_APPROVAL_REQUIRED` carrying a structured approval request.
 */
export class ActionAuthorizer {
  constructor(private readonly options: ActionAuthorizerOptions) {}

  authorize(request: AuthorizedActionRequest): AuthorizedActionSource {
    const actor = request.actor ?? 'system:approval-authorizer';
    const spendLike = request.spend !== undefined || isSpendLikeUseCase(request.use_case);
    const riskTier: RiskTier = spendLike ? 'high' : (request.risk_tier ?? 'medium');
    const impactSummary =
      request.impact_summary?.trim() ||
      `${request.connector} → ${request.destination} (${request.use_case})`;
    const nowMs = request.nowMs ?? Date.now();
    const paymentContext: SpendPaymentContext = {
      connector: request.connector,
      destination: request.destination,
      use_case: request.use_case,
      impact_summary: impactSummary,
      ...(request.script_preview ? { script_preview: request.script_preview } : {}),
    };

    if (!spendLike && isOwnWorkspaceReversibleSandboxAction({ ...request, risk_tier: riskTier })) {
      return {
        mode: 'own_workspace',
        action_key: `own_workspace:${request.use_case}:${request.run_id}`,
      };
    }

    const gate = this.options.approvalGate;
    let spendCheckpointId: string | undefined;
    if (spendLike) {
      const facts = normalizeSpendFacts(request.spend, request.destination);
      const store = new CheckpointStore(gate.getDatabase());
      const resolution = store.resolveSpendAction({
        runId: request.run_id,
        facts,
        expectedTuple: {
          connector: request.connector,
          destination: request.destination,
          use_case: request.use_case,
        },
        nowMs,
      });
      if (resolution.status === 'missing') {
        throw spendCheckpointRequiredError({ facts, context: paymentContext });
      }
      if (resolution.status === 'payment_expired') {
        throw spendPaymentExpiredError({ resolution, context: paymentContext });
      }
      if (resolution.status === 'payment_pending') {
        throw new AiloraError(
          'ERR_APPROVAL_REQUIRED',
          'The payment confirmation for this spend checkpoint is still pending',
          {
            details: {
              approval_pending: true,
              existing_approval_id: resolution.approvalId,
              approval_request: {
                ...resolution.paymentRequest,
                allowed_scopes: ['once'],
              },
            },
          },
        );
      }
      if (resolution.status === 'approved_with_payment') {
        if (request.approval_id && request.approval_id !== resolution.approvalId) {
          throw new AiloraError(
            'ERR_APPROVAL_MISMATCH',
            'The supplied approval id is not bound to this spend checkpoint',
          );
        }
        const approval = withImmediateTx(gate.getDatabase(), () => {
          const consumed = gate.verifyAndConsumeGrant(resolution.approvalId, {
            connector: request.connector,
            destination: request.destination,
            use_case: request.use_case,
            run_id: request.run_id,
            risk_tier: 'high',
            actor,
            nowMs,
          });
          store.markConsumed(resolution.checkpoint.id, {
            actor,
            approvalId: consumed.id,
            nowMs,
          });
          return consumed;
        });
        return {
          mode: 'approval',
          approval,
          spend_checkpoint_id: resolution.checkpoint.id,
        };
      }
      spendCheckpointId = resolution.checkpoint.id;
    }

    if (request.approval_id) {
      const approval = this.consumeApprovalForRequest({
        approvalId: request.approval_id,
        request,
        actor,
        riskTier,
        nowMs,
        spendCheckpointId,
      });
      return {
        mode: 'approval',
        approval,
        ...(spendCheckpointId ? { spend_checkpoint_id: spendCheckpointId } : {}),
      };
    }

    const existing = gate.findActiveApprovalForRun({
      connector: request.connector,
      destination: request.destination,
      use_case: request.use_case,
      run_id: request.run_id,
      risk_tier: riskTier,
      nowMs,
    });
    if (existing) {
      const approval = this.consumeApprovalForRequest({
        approvalId: existing.id,
        request,
        actor,
        riskTier,
        nowMs,
        spendCheckpointId,
      });
      return {
        mode: 'approval',
        approval,
        ...(spendCheckpointId ? { spend_checkpoint_id: spendCheckpointId } : {}),
      };
    }

    if (this.options.preapprovalStore && riskTier !== 'high') {
      const grant = this.options.preapprovalStore.consumeCapabilityGrant({
        connector: request.connector,
        destination: request.destination,
        use_case: request.use_case,
        runId: request.run_id,
        actor,
        ...(request.nowMs !== undefined ? { nowMs: request.nowMs } : {}),
      });
      if (grant) {
        const reversibleWriteTarget =
          this.options.preapprovalStore.resolveReversibleWriteGrantTarget({
            connector: request.connector,
            destination: request.destination,
            use_case: request.use_case,
          });
        return {
          mode: 'capability_grant',
          grant,
          ...(reversibleWriteTarget ? { reversible_write_target: reversibleWriteTarget } : {}),
        };
      }
    }

    if (
      this.options.preapprovalStore &&
      riskTier !== 'high' &&
      request.routine_id &&
      (request.permission_mode ?? 'auto') === 'auto'
    ) {
      const preapproval = this.options.preapprovalStore.consumeForRoutineAction({
        connector: request.connector,
        destination: request.destination,
        use_case: request.use_case,
        runId: request.run_id,
        routineId: request.routine_id,
        actor,
        ...(request.nowMs !== undefined ? { nowMs: request.nowMs } : {}),
      });
      if (preapproval) {
        return { mode: 'preapproval', preapproval };
      }
    }

    const allowedScopes: readonly ApprovalScope[] =
      riskTier === 'high' ? ['once'] : ['once', 'run'];

    throw new AiloraError(
      'ERR_APPROVAL_REQUIRED',
      `Approval is required for ${request.connector} action "${request.use_case}" to ${request.destination}`,
      {
        details: {
          approval_request: {
            connector: request.connector,
            destination: request.destination,
            use_case: request.use_case,
            impact_summary: impactSummary,
            ...(request.script_preview ? { script_preview: request.script_preview } : {}),
            risk_tier: riskTier,
            allowed_scopes: [...allowedScopes],
          },
          ...(request.routine_id ? { routine_id: request.routine_id } : {}),
          request_nonce: randomUUID(),
        },
      },
    );
  }

  private consumeApprovalForRequest(input: {
    readonly approvalId: string;
    readonly request: AuthorizedActionRequest;
    readonly actor: string;
    readonly riskTier: RiskTier;
    readonly nowMs: number;
    readonly spendCheckpointId?: string | undefined;
  }): ApprovalRecord {
    const { request, actor, riskTier, nowMs, spendCheckpointId } = input;
    const gate = this.options.approvalGate;
    const verify = (): ApprovalRecord =>
      gate.verifyAndConsumeGrant(input.approvalId, {
        connector: request.connector,
        destination: request.destination,
        use_case: request.use_case,
        run_id: request.run_id,
        risk_tier: riskTier,
        actor,
        nowMs,
      });
    if (!spendCheckpointId) return verify();
    const store = new CheckpointStore(gate.getDatabase());
    return withImmediateTx(gate.getDatabase(), () => {
      const consumed = verify();
      store.markConsumed(spendCheckpointId, {
        actor,
        approvalId: consumed.id,
        nowMs,
      });
      return consumed;
    });
  }
}
