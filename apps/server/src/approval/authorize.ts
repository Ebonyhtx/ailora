import { randomUUID } from 'node:crypto';
import {
  AiloraError,
  type ApprovalPreapproval,
  type ApprovalRecord,
  type ApprovalScope,
  type RiskTier,
} from '@ailora/protocol';
import type { ApprovalGate } from './gate.js';
import { PreapprovalStore } from './preapproval.js';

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
}

export type AuthorizedActionSource =
  | { readonly mode: 'approval'; readonly approval: ApprovalRecord }
  | { readonly mode: 'preapproval'; readonly preapproval: ApprovalPreapproval };

export interface ActionAuthorizerOptions {
  readonly approvalGate: ApprovalGate;
  readonly preapprovalStore?: PreapprovalStore | undefined;
}

/**
 * Central fail-closed action authorization (`ADR-0031`):
 * 1. An explicit approval id is verified and consumed (single-use for `once`).
 * 2. An already-approved out-of-band grant for this run tuple is consumed automatically
 *    when a suspended worker resumes.
 * 3. Only unattended routines in `auto` mode may consume a routine-bound, action-capped,
 *    revocable non-payment pre-approval.
 * 4. Otherwise throws `ERR_APPROVAL_REQUIRED` carrying a structured approval request.
 */
export class ActionAuthorizer {
  constructor(private readonly options: ActionAuthorizerOptions) {}

  authorize(request: AuthorizedActionRequest): AuthorizedActionSource {
    const actor = request.actor ?? 'system:approval-authorizer';
    const riskTier: RiskTier = request.risk_tier ?? 'medium';
    const impactSummary =
      request.impact_summary?.trim() ||
      `${request.connector} → ${request.destination} (${request.use_case})`;

    if (request.approval_id) {
      const approval = this.options.approvalGate.verifyAndConsumeGrant(request.approval_id, {
        connector: request.connector,
        destination: request.destination,
        use_case: request.use_case,
        run_id: request.run_id,
        actor,
        ...(request.nowMs !== undefined ? { nowMs: request.nowMs } : {}),
      });
      return { mode: 'approval', approval };
    }

    const existing = this.options.approvalGate.findActiveApprovalForRun({
      connector: request.connector,
      destination: request.destination,
      use_case: request.use_case,
      run_id: request.run_id,
      ...(request.nowMs !== undefined ? { nowMs: request.nowMs } : {}),
    });
    if (existing) {
      const approval = this.options.approvalGate.verifyAndConsumeGrant(existing.id, {
        connector: request.connector,
        destination: request.destination,
        use_case: request.use_case,
        run_id: request.run_id,
        actor,
        ...(request.nowMs !== undefined ? { nowMs: request.nowMs } : {}),
      });
      return { mode: 'approval', approval };
    }

    if (
      this.options.preapprovalStore &&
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
}
