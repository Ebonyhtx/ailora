import {
  AiloraError,
  normalizeOrigin,
  type BrowserActionRequest,
  type BrowserStructuredEffect,
} from '@ailora/protocol';
import {
  ActionAuthorizer,
  CheckpointStore,
  loadApprovalPolicy,
  normalizeSpendFacts,
  spendCheckpointRequiredError,
  spendPaymentExpiredError,
  type AuthorizedActionRequest,
  type AuthorizedActionSource,
  type SpendPaymentContext,
} from '../../approval/index.js';
import { appendAuditLog, withImmediateTx } from '../../db/index.js';
import { parseSnapshot } from './helpers.js';
import { hasSavedSiteState } from './site-state.js';
import type { BrowserManagerContext, BrowserSessionRow } from './types.js';

export function requireAuthorizer(ctx: BrowserManagerContext): ActionAuthorizer {
  return new ActionAuthorizer({
    approvalGate: ctx.options.approvalGate,
    preapprovalStore: ctx.preapprovalStore,
  });
}

export function buildSiteBrowserAuthorizationRequest(
  ctx: BrowserManagerContext,
  input: {
    readonly session: BrowserSessionRow;
    readonly request: BrowserActionRequest;
    readonly useCase:
      | 'browser_navigate'
      | 'browser_snapshot'
      | 'browser_scroll'
      | 'browser_screenshot'
      | 'browser_click'
      | 'browser_type'
      | 'browser_delete'
      | 'browser_send';
    readonly origin: string;
    readonly effects: readonly BrowserStructuredEffect[];
    readonly action?: 'click' | 'type' | undefined;
    readonly impactSummary: string;
    readonly riskTier?: 'low' | 'medium' | 'high' | undefined;
    /** Prefer a fresh once approval for this exact action over a reusable grant. */
    readonly preferActiveApproval?: boolean | undefined;
    readonly deferConsumption?: boolean | undefined;
    readonly originChannel?: string | undefined;
    readonly crossOriginJump?: boolean | undefined;
  },
): AuthorizedActionRequest | undefined {
  const origin = normalizeOrigin(input.origin, { assumeHttps: true });
  if (!origin) {
    if (input.action) {
      throw new AiloraError(
        'ERR_POLICY_DENIED',
        'Browser interaction origin could not be determined safely',
        {
          details: {
            reason_code: 'browser_origin_unresolved',
            agent_feedback:
              'The browser interaction origin could not be determined safely. Do not guess the site or retry; report back to the user instead.',
            user_summary: '浏览器操作无法确认目标网站，已经拦下。',
          },
        },
      );
    }
    return undefined;
  }
  const runId = input.session.run_id ?? 'browser';
  const nowMs = ctx.nowMs();
  const resolvedRiskTier =
    input.riskTier ??
    (input.useCase === 'browser_delete' || input.useCase === 'browser_send' ? 'high' : 'medium');
  let approvalId = input.request.approval_id;
  if (!approvalId && input.preferActiveApproval) {
    const active = ctx.options.approvalGate.findActiveApprovalForRun({
      connector: 'browser',
      destination: origin,
      use_case: input.useCase,
      run_id: runId,
      risk_tier: resolvedRiskTier,
      nowMs,
    });
    if (active) approvalId = active.id;
  }
  const isReadOnlyEffects =
    input.effects.length > 0 && input.effects.every((effect) => effect === 'read_only');
  // ADR-0108 / ADR-0109 / ADR-0112: a host-verified actively connected local Chrome tab inside
  // the `Ailora` Tab Group authorizes non-red-line browsing & UI interactions on its authorized
  // origin (cross-origin jumps to unauthorized domains, payments, deletes, external sends, form
  // submits, password fields, credentials, permission_mode='ask', browser='deny', and
  // inbound_email stay strictly fail-closed).
  const boundTokenId = ctx.sessionBridgeTokens.get(input.session.id);
  const extensionTabGranted =
    input.session.provider === 'extension-tab' &&
    Boolean(input.session.tab_id) &&
    input.originChannel !== 'inbound_email' &&
    input.crossOriginJump !== true &&
    ctx.bridge
      .listConnectedGrants()
      .some(
        (grant) =>
          grant.connected &&
          grant.tab_id === input.session.tab_id &&
          (!boundTokenId || grant.token_id === boundTokenId),
      );
  const sessionAuthenticated =
    ctx.authenticatedSessions.has(input.session.id) ||
    ctx.sessionSecrets.has(input.session.id) ||
    Boolean(input.session.profile_key && hasSavedSiteState(ctx, input.session.profile_key, nowMs));
  const allowDefaultRead =
    isReadOnlyEffects &&
    input.session.provider !== 'extension-tab' &&
    input.originChannel !== 'inbound_email' &&
    !sessionAuthenticated &&
    !hasSavedSiteState(ctx, origin, nowMs) &&
    loadApprovalPolicy(ctx.options.db).web_fetch === 'auto';
  return {
    connector: 'browser',
    destination: origin,
    use_case: input.useCase,
    run_id: runId,
    ...(approvalId ? { approval_id: approvalId } : {}),
    ...(input.request.routine_id ? { routine_id: input.request.routine_id } : {}),
    ...(input.request.permission_mode ? { permission_mode: input.request.permission_mode } : {}),
    ...(input.originChannel ? { origin_channel: input.originChannel } : {}),
    risk_tier: resolvedRiskTier,
    detail: {
      origin,
      effects: [...input.effects],
      ...(input.action ? { action: input.action } : {}),
      ...(input.action ? { action_class: input.action } : {}),
      ...(extensionTabGranted ? { extension_tab_granted: true } : {}),
      ...(allowDefaultRead ? { allow_default_read: true } : {}),
    },
    impact_summary: input.impactSummary,
    actor: 'orchestrator:browser-session-manager',
    nowMs,
    ...(input.deferConsumption ? { defer_consumption: true } : {}),
  };
}

export function finalizeDeferredSiteAuthorization(
  ctx: BrowserManagerContext,
  source: AuthorizedActionSource | undefined,
  request: AuthorizedActionRequest | undefined,
  session: BrowserSessionRow,
): ReturnType<ActionAuthorizer['finalizeDeferred']> | undefined {
  if (!source || !request) return undefined;
  if (
    !(
      source.mode === 'approval' ||
      source.mode === 'autonomy_grant' ||
      source.mode === 'policy_allow'
    ) ||
    source.deferred !== true
  ) {
    return undefined;
  }
  const finalized = requireAuthorizer(ctx).finalizeDeferred(
    source,
    request,
    'orchestrator:browser-session-manager',
    ctx.nowMs(),
  );
  if (!finalized.consumed) {
    appendAuditLog(ctx.options.db, {
      actor: 'orchestrator:browser-session-manager',
      plane: 'approval',
      action: 'browser.consumption_missed',
      targetRef: session.id,
      metadata: {
        run_id: session.run_id,
        reason: finalized.error?.message ?? 'scope_unavailable_after_action',
      },
      timestamp: new Date(ctx.nowMs()).toISOString(),
    });
  }
  return finalized;
}

export async function verifyPaymentApproval(
  ctx: BrowserManagerContext,
  session: BrowserSessionRow,
  input: BrowserActionRequest,
  destination: string,
  actor: 'agent' | 'user',
): Promise<void> {
  const snapshot = parseSnapshot(session.last_snapshot_json);
  const runId = session.run_id ?? 'browser';
  const approvalPolicy = loadApprovalPolicy(ctx.options.db);
  const nowMs = ctx.nowMs();
  if (approvalPolicy.payment_and_delete !== 'always_once') {
    throw new AiloraError(
      'ERR_APPROVAL_HIGH_RISK_SCOPE',
      'Payment and delete red lines cannot be weakened',
    );
  }
  const merchant = snapshot?.payment_merchant ?? destination;
  const pre = ctx.preapprovalStore.assertPaymentPreapproval({
    connector: 'browser',
    destination,
    use_case: 'browser_purchase',
    merchant,
    ...(snapshot?.payment_amount_usd !== undefined
      ? { amountUsd: snapshot.payment_amount_usd }
      : {}),
    ...(input.preapproval_id ? { preapprovalId: input.preapproval_id } : {}),
    nowMs,
  });
  const amountText =
    snapshot?.payment_amount_usd !== undefined ? ` $${snapshot.payment_amount_usd}` : '';
  const spendFacts = normalizeSpendFacts(
    {
      ...(snapshot?.payment_amount_usd !== undefined
        ? { amount: snapshot.payment_amount_usd, currency: 'USD' }
        : {}),
      target: merchant,
    },
    destination,
  );
  const spendContext: SpendPaymentContext = {
    connector: 'browser',
    destination,
    use_case: 'browser_purchase',
    impact_summary: `确认支付${amountText}给 ${merchant}`,
  };
  const spendStore = new CheckpointStore(ctx.options.approvalGate.getDatabase());
  const spendResolution = spendStore.resolveSpendAction({
    runId,
    facts: spendFacts,
    expectedTuple: {
      connector: 'browser',
      destination,
      use_case: 'browser_purchase',
    },
    nowMs,
  });
  if (spendResolution.status === 'missing') {
    throw spendCheckpointRequiredError({ facts: spendFacts, context: spendContext });
  }
  if (spendResolution.status === 'payment_expired') {
    throw spendPaymentExpiredError({ resolution: spendResolution, context: spendContext });
  }
  if (spendResolution.status === 'payment_pending') {
    throw new AiloraError(
      'ERR_APPROVAL_REQUIRED',
      'Payment confirmation for this spend checkpoint is still pending',
      {
        details: {
          approval_pending: true,
          existing_approval_id: spendResolution.approvalId,
          approval_request: {
            ...spendResolution.paymentRequest,
            allowed_scopes: ['once'],
          },
        },
      },
    );
  }
  if (spendResolution.status === 'approved_with_payment') {
    if (input.approval_id && input.approval_id !== spendResolution.approvalId) {
      throw new AiloraError(
        'ERR_APPROVAL_MISMATCH',
        'The supplied approval id is not bound to this spend checkpoint',
      );
    }
    withImmediateTx(ctx.options.db, () => {
      ctx.options.approvalGate.verifyAndConsumeGrant(spendResolution.approvalId, {
        connector: 'browser',
        destination,
        use_case: 'browser_purchase',
        run_id: runId,
        risk_tier: 'high',
        actor: 'orchestrator:browser-session-manager',
        nowMs,
      });
      spendStore.markConsumed(spendResolution.checkpoint.id, {
        actor: 'orchestrator:browser-session-manager',
        approvalId: spendResolution.approvalId,
        nowMs,
      });
    });
    return;
  }
  const spendCheckpointId =
    spendResolution.status === 'approved_spend_only' ? spendResolution.checkpoint.id : undefined;
  const activeApproval = input.approval_id
    ? ctx.options.approvalGate.getById(input.approval_id)
    : ctx.options.approvalGate.findActiveApprovalForRun({
        connector: 'browser',
        destination,
        use_case: 'browser_purchase',
        run_id: runId,
        risk_tier: 'high',
        nowMs,
      });
  if (!activeApproval || !input.approval_id) {
    if (!activeApproval) {
      throw new AiloraError(
        'ERR_APPROVAL_REQUIRED',
        'Fresh once payment confirmation is required at checkout',
        {
          details: {
            fresh_payment_confirmation_required: true,
            preapproval_id: pre.preapproval.id,
            use_case: 'browser_purchase',
            merchant,
            ...(spendCheckpointId ? { spend_checkpoint_id: spendCheckpointId } : {}),
            approval_request: {
              connector: 'browser',
              destination,
              use_case: 'browser_purchase',
              impact_summary: `确认支付${amountText}给 ${merchant}`,
              risk_tier: 'high',
              allowed_scopes: ['once'],
            },
          },
        },
      );
    }
  }
  const approvalId = input.approval_id ?? activeApproval!.id;
  const approval = ctx.options.approvalGate.getById(approvalId);
  if (!approval) {
    throw new AiloraError('ERR_APPROVAL_REQUIRED', 'Payment approval not found');
  }
  if (approval.scope !== 'once' || approval.risk_tier !== 'high') {
    throw new AiloraError(
      'ERR_APPROVAL_HIGH_RISK_SCOPE',
      'Payments require a fresh high-risk once confirmation only',
    );
  }
  const decidedAt = Date.parse(approval.decided_at ?? approval.created_at);
  if (!Number.isFinite(decidedAt) || nowMs - decidedAt > 15 * 60 * 1000) {
    throw new AiloraError(
      'ERR_APPROVAL_EXPIRED',
      'Payment confirmation must be fresh (within 15 minutes)',
    );
  }
  const consumeApproval = (): void => {
    ctx.options.approvalGate.verifyAndConsumeGrant(approvalId, {
      connector: 'browser',
      destination,
      use_case: 'browser_purchase',
      run_id: runId,
      risk_tier: 'high',
      actor: 'orchestrator:browser-session-manager',
      nowMs,
    });
  };
  if (spendCheckpointId) {
    withImmediateTx(ctx.options.db, () => {
      consumeApproval();
      spendStore.markConsumed(spendCheckpointId, {
        actor: 'orchestrator:browser-session-manager',
        approvalId,
        nowMs,
      });
    });
  } else {
    consumeApproval();
  }
  void actor;
}
