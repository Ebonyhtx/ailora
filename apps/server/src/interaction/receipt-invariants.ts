import {
  MainTurnResponseSchema,
  type ActionReceipt,
  type MainTurnResponse,
} from '@ailora/protocol';

/**
 * ADR-0041 §7 / ADR-0061 — receipt-reference invariants and structured MainTurnResponse
 * validation. Runtime never composes user-facing confirmation or fallback prose; the model
 * writes the reply from structured tool facts. This module contains no sentence detection.
 */

export interface ReceiptRefContext {
  readonly turnId: string;
  readonly threadId: string;
}

export class ReceiptInvariantError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`Invalid MainTurnResponse receipt references: ${issues.join(', ')}`);
    this.name = 'ReceiptInvariantError';
    this.issues = issues;
  }
}

export function assertReceiptRefs(
  response: MainTurnResponse,
  receipts: readonly ActionReceipt[],
  context: ReceiptRefContext,
): void {
  const byId = new Map(receipts.map((receipt) => [receipt.receipt_id, receipt]));
  const issues: string[] = [];
  for (const claim of response.action_claims) {
    const receipt = byId.get(claim.receipt_id);
    if (!receipt) {
      issues.push(`unknown_receipt:${claim.receipt_id}`);
      continue;
    }
    if (receipt.turn_id !== context.turnId || receipt.thread_id !== context.threadId) {
      issues.push(`wrong_owner:${claim.receipt_id}`);
      continue;
    }
    if (receipt.status !== 'ok') {
      issues.push(`receipt_not_ok:${claim.receipt_id}:${receipt.status}`);
      continue;
    }
    if (receipt.effect_kind !== claim.claim_kind) {
      issues.push(`claim_kind_mismatch:${claim.receipt_id}`);
    }
  }
  if (issues.length > 0) throw new ReceiptInvariantError(issues);
}

export interface MainTurnParseResult {
  readonly ok: boolean;
  readonly response?: MainTurnResponse | undefined;
  readonly issues: readonly string[];
}

export function parseMainTurnResponseText(rawText: string): MainTurnParseResult {
  const original = rawText.replace(/^\uFEFF/, '').trim();
  if (!original) return { ok: false, issues: ['empty_output'] };
  let candidate = original;
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(candidate);
  if (fenced) candidate = fenced[1]!.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) {
      return { ok: false, issues: ['malformed_json'] };
    }
    try {
      parsed = JSON.parse(candidate.slice(start, end + 1));
    } catch {
      return { ok: false, issues: ['malformed_json'] };
    }
  }
  const validated = MainTurnResponseSchema.safeParse(parsed);
  if (!validated.success) {
    const issues = validated.error.issues
      .slice(0, 8)
      .map((issue) => `schema:${issue.path.join('.') || 'response'}:${issue.code}`);
    return { ok: false, issues };
  }
  return { ok: true, response: validated.data, issues: [] };
}

export function validateMainTurnResponse(
  rawText: string,
  receipts: readonly ActionReceipt[],
  context: ReceiptRefContext,
): MainTurnParseResult {
  const parsed = parseMainTurnResponseText(rawText);
  if (!parsed.ok || !parsed.response) return parsed;
  try {
    assertReceiptRefs(parsed.response, receipts, context);
  } catch (error) {
    if (error instanceof ReceiptInvariantError) {
      return { ok: false, issues: error.issues };
    }
    return { ok: false, issues: ['receipt_validation_failed'] };
  }
  return parsed;
}

export function buildStructuredTurnCorrectionPrompt(
  issues: readonly string[],
  receipts: readonly ActionReceipt[] = [],
  options: { readonly toolsAvailable?: boolean | undefined } = {},
): string {
  const receiptLines = receipts.map(
    (receipt) =>
      `- receipt_id=${receipt.receipt_id} status=${receipt.status} effect_kind=${receipt.effect_kind} safe_summary_key=${receipt.safe_summary_key} tool=${receipt.tool_name}`,
  );
  const toolsAvailable = options.toolsAvailable !== false;
  return [
    '<turn_response_correction>',
    'Your previous output did not satisfy the required strict JSON MainTurnResponse contract.',
    ...issues.slice(0, 8).map((issue) => `- ${issue}`),
    'Return one raw JSON object only, with no markdown fences or prose outside it:',
    '{"action_claims":[{"receipt_id":"<same-turn action_receipt.receipt_id>","claim_kind":"<action_receipt.effect_kind>"}],"reply_text":"<conversational text only>"}',
    'Use action_claims only to reference same-turn receipts with status ok. Never claim a failed or awaiting action succeeded. Write reply_text yourself from the structured tool facts: state failures and waiting-for-confirmation outcomes honestly, and never invent unexecuted actions.',
    toolsAvailable
      ? 'Your tools are still available for this correction step. If the user needs a structured choice/form/media card, call the matching tool first, then return the final JSON. Never say a card, file, or action was handed over unless a same-turn successful tool result or receipt exists.'
      : 'No tools are available in this correction step because the turn already executed something. Never claim a new tool action or card was shown; only describe actions backed by the same-turn receipts listed below.',
    ...(receiptLines.length > 0
      ? ['Same-turn receipts available (runtime-generated, never invent others):', ...receiptLines]
      : []),
    '</turn_response_correction>',
  ].join('\n');
}
