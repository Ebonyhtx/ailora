import { AiloraError, canonicalSpendFingerprint, type CheckpointSpend } from '@ailora/protocol';
import {
  buildSpendCheckpointRequest,
  type CheckpointPaymentRequest,
  type SpendActionFacts,
  type SpendGateResolution,
} from './checkpoints.js';

export interface SpendPaymentContext {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly impact_summary: string;
  readonly script_preview?: string | undefined;
}

export function normalizeSpendFacts(
  raw: SpendActionFacts | undefined,
  fallbackDestination: string,
): SpendActionFacts & { readonly complete_for_merge: boolean } {
  const amount =
    typeof raw?.amount === 'number' && Number.isFinite(raw.amount) && raw.amount > 0
      ? raw.amount
      : undefined;
  const currency =
    typeof raw?.currency === 'string' && raw.currency.trim()
      ? raw.currency.trim().toUpperCase().slice(0, 8)
      : undefined;
  const target =
    typeof raw?.target === 'string' && raw.target.trim()
      ? raw.target.trim().slice(0, 240)
      : fallbackDestination.trim().slice(0, 240);
  const quoteRef =
    typeof raw?.quote_ref === 'string' && raw.quote_ref.trim()
      ? raw.quote_ref.trim().slice(0, 240)
      : undefined;
  const balanceText =
    typeof raw?.balance_text === 'string' && raw.balance_text.trim()
      ? raw.balance_text.trim().slice(0, 120)
      : undefined;
  return {
    ...(amount !== undefined ? { amount } : {}),
    ...(currency !== undefined ? { currency } : {}),
    ...(target ? { target } : {}),
    ...(quoteRef !== undefined ? { quote_ref: quoteRef } : {}),
    ...(balanceText !== undefined ? { balance_text: balanceText } : {}),
    complete_for_merge: Boolean(amount !== undefined && currency && target && fallbackDestination),
  };
}

export function spendFactsToSpend(facts: SpendActionFacts): CheckpointSpend {
  return {
    ...(facts.amount !== undefined ? { amount: facts.amount } : {}),
    ...(facts.currency !== undefined ? { currency: facts.currency } : {}),
    ...(facts.target !== undefined ? { target: facts.target } : {}),
    ...(facts.quote_ref !== undefined ? { quote_ref: facts.quote_ref } : {}),
    ...(facts.balance_text !== undefined ? { balance_text: facts.balance_text } : {}),
  };
}

export function buildPaymentApprovalRequest(
  context: SpendPaymentContext,
): CheckpointPaymentRequest & { readonly allowed_scopes: readonly ['once'] } {
  return {
    connector: context.connector,
    destination: context.destination,
    use_case: context.use_case,
    impact_summary: context.impact_summary,
    ...(context.script_preview ? { script_preview: context.script_preview } : {}),
    risk_tier: 'high',
    allowed_scopes: ['once'],
  };
}

export function spendCheckpointRequiredError(input: {
  readonly facts: SpendActionFacts & { readonly complete_for_merge?: boolean | undefined };
  readonly context: SpendPaymentContext;
  readonly title?: string | undefined;
}): AiloraError {
  const spend = spendFactsToSpend(input.facts);
  const fingerprint = canonicalSpendFingerprint(spend);
  const checkpointRequest = buildSpendCheckpointRequest(input.facts, {
    impactSummary: input.context.impact_summary,
    ...(input.title ? { title: input.title } : {}),
  });
  const paymentRequest = buildPaymentApprovalRequest(input.context);
  return new AiloraError(
    'ERR_HUMAN_CHECKPOINT_REQUIRED',
    'A human spend checkpoint must be approved before this spend action can run',
    {
      details: {
        human_checkpoint_required: true,
        spend_fingerprint: fingerprint,
        checkpoint_request: checkpointRequest,
        payment_request: paymentRequest,
        merge_payment: input.facts.complete_for_merge === true,
      },
    },
  );
}

export function spendPaymentExpiredError(input: {
  readonly resolution: Extract<SpendGateResolution, { readonly status: 'payment_expired' }>;
  readonly context?: SpendPaymentContext | undefined;
}): AiloraError {
  const stored = input.resolution.paymentRequest;
  const paymentRequest: CheckpointPaymentRequest = stored ?? {
    connector: input.context?.connector ?? 'unknown',
    destination: input.context?.destination ?? '',
    use_case: input.context?.use_case ?? 'payment',
    impact_summary: input.context?.impact_summary ?? '重新确认本次支付',
    risk_tier: 'high',
    allowed_scopes: ['once'],
  };
  return new AiloraError(
    'ERR_PAYMENT_APPROVAL_EXPIRED',
    'The payment confirmation attached to this spend checkpoint has expired; reconfirm the same payment',
    {
      details: {
        checkpoint_id: input.resolution.checkpoint.id,
        spend_fingerprint: input.resolution.fingerprint,
        spend: input.resolution.spend,
        payment_request: paymentRequest,
        previous_approval_id: input.resolution.previousApprovalId,
      },
    },
  );
}
