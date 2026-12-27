import { AiloraError, type RiskTier } from '@ailora/protocol';
import type { ApprovalGate } from './gate.js';
import {
  PermissionEngine,
  type AuthorizedActionSource,
  type PermissionDetail,
} from './permission-engine.js';
import type { AutonomyGrantKind } from '@ailora/protocol';
import type { PreapprovalStore } from './preapproval.js';

export type { AuthorizedActionSource } from './permission-engine.js';

export interface AuthorizedActionRequest {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly run_id: string;
  readonly approval_id?: string | undefined;
  readonly routine_id?: string | undefined;
  readonly task_id?: string | undefined;
  readonly thread_id?: string | undefined;
  readonly permission_mode?: 'auto' | 'ask' | undefined;
  readonly origin_channel?: string | undefined;
  readonly risk_tier?: RiskTier | undefined;
  readonly impact_summary?: string | undefined;
  readonly script_preview?: string | undefined;
  readonly actor?: string | undefined;
  readonly nowMs?: number | undefined;
  readonly capability_hint?: AutonomyGrantKind | undefined;
  readonly detail?: PermissionDetail | undefined;
  readonly defer_consumption?: boolean | undefined;
  readonly spend?:
    | {
        readonly amount?: number | undefined;
        readonly currency?: string | undefined;
        readonly target?: string | undefined;
        readonly quote_ref?: string | undefined;
        readonly balance_text?: string | undefined;
      }
    | undefined;
}

export interface ActionAuthorizerOptions {
  readonly approvalGate: ApprovalGate;
  /** Payment-only pre-approvals remain handled by the protected spend flow. */
  readonly preapprovalStore?: PreapprovalStore | undefined;
}

/**
 * Thin compatibility adapter over `PermissionEngine` (ADR-0083). Production authorization
 * always flows through the unified decision ladder; callers keep the structured
 * `ERR_APPROVAL_REQUIRED` / spend checkpoint error contract.
 */
export class ActionAuthorizer {
  private readonly engine: PermissionEngine;

  constructor(options: ActionAuthorizerOptions) {
    this.engine = new PermissionEngine(options);
  }

  getEngine(): PermissionEngine {
    return this.engine;
  }

  authorize(request: AuthorizedActionRequest): AuthorizedActionSource {
    const decision = this.engine.evaluate({
      connector: request.connector,
      destination: request.destination,
      use_case: request.use_case,
      run_id: request.run_id,
      risk_tier: request.risk_tier ?? 'medium',
      ...(request.approval_id ? { approval_id: request.approval_id } : {}),
      ...(request.routine_id ? { routine_id: request.routine_id } : {}),
      ...(request.task_id ? { task_id: request.task_id } : {}),
      ...(request.thread_id ? { thread_id: request.thread_id } : {}),
      ...(request.permission_mode ? { permission_mode: request.permission_mode } : {}),
      ...(request.origin_channel ? { origin_channel: request.origin_channel } : {}),
      ...(request.impact_summary ? { impact_summary: request.impact_summary } : {}),
      ...(request.script_preview ? { script_preview: request.script_preview } : {}),
      ...(request.actor ? { actor: request.actor } : {}),
      ...(request.nowMs !== undefined ? { nowMs: request.nowMs } : {}),
      ...(request.capability_hint ? { capability_hint: request.capability_hint } : {}),
      ...(request.detail ? { detail: request.detail } : {}),
      ...(request.defer_consumption ? { defer_consumption: true } : {}),
      ...(request.spend ? { spend: request.spend } : {}),
    });
    if (decision.outcome === 'allow' && decision.source) {
      return decision.source;
    }
    if (decision.error) throw decision.error;
    if (decision.outcome === 'deny') {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        decision.agent_feedback ?? 'This action is not allowed by the current permission scope',
        {
          details: {
            reason_code: decision.reason_code,
            agent_feedback: decision.agent_feedback,
            user_summary: decision.user_summary,
          },
        },
      );
    }
    throw new AiloraError('ERR_APPROVAL_REQUIRED', 'Approval is required for this action');
  }

  /**
   * Records consumption for a deferred authorization only after the real action succeeded.
   * Returns a structured result instead of throwing so callers can report the delivered
   * action honestly even if the matching scope disappeared in the meantime.
   */
  finalizeDeferred(
    source: AuthorizedActionSource,
    request: AuthorizedActionRequest,
    actor = 'system:permission-engine',
    nowMs = Date.now(),
  ): ReturnType<PermissionEngine['finalizeDeferredAuthorization']> {
    return this.engine.finalizeDeferredAuthorization({
      source,
      request: {
        connector: request.connector,
        destination: request.destination,
        use_case: request.use_case,
        risk_tier: request.risk_tier ?? 'medium',
        run_id: request.run_id,
        ...(request.routine_id ? { routine_id: request.routine_id } : {}),
        ...(request.task_id ? { task_id: request.task_id } : {}),
        ...(request.thread_id ? { thread_id: request.thread_id } : {}),
        ...(request.permission_mode ? { permission_mode: request.permission_mode } : {}),
        ...(request.origin_channel ? { origin_channel: request.origin_channel } : {}),
        ...(request.capability_hint ? { capability_hint: request.capability_hint } : {}),
        ...(request.detail ? { detail: request.detail } : {}),
        ...(request.approval_id ? { approval_id: request.approval_id } : {}),
      },
      actor,
      nowMs,
    });
  }
}
