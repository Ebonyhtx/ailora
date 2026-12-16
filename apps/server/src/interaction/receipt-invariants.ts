import {
  MainTurnResponseSchema,
  type ActionReceipt,
  type MainTurnResponse,
} from '@ailora/protocol';

/**
 * ADR-0041 §7 — receipt-reference invariants and structured MainTurnResponse validation.
 *
 * This module contains no natural-language claim detection. It only checks the structured
 * response contract and runtime-generated receipt ownership/status invariants.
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

const SAFE_SUMMARY_COPY: Readonly<Record<string, string>> = {
  preference_saved: '已经记下你的偏好。',
  companion_renamed: '已经改好称呼。',
  memory_tidied: '记忆已经整理好了。',
  personality_updated: '已经把这处想法写进手稿。',
  personality_pending: '这处修改还在等你确认。',
  commitment_set: '已经替你安排好了。',
  commitment_pending: '这件事还在等你确认，确认之后才会开始。',
  watch_updated: '已经更新到关注里了。',
  task_delegated: '已经交办到台下了。',
  task_updated: '已经按你的意思更新了这件事的安排。',
  collection_updated: '收藏已经更新好了。',
  action_done: '已经办好了。',
  action_pending: '这件事还在等你确认。',
  action_failed: '刚才这一步没能完成，请再试一次。',
  media_presented: '',
  question_asked: '',
};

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
): string {
  const receiptLines = receipts.map(
    (receipt) =>
      `- receipt_id=${receipt.receipt_id} status=${receipt.status} effect_kind=${receipt.effect_kind} safe_summary_key=${receipt.safe_summary_key}`,
  );
  return [
    '<turn_response_correction>',
    'Your previous output did not satisfy the required strict JSON MainTurnResponse contract.',
    ...issues.slice(0, 8).map((issue) => `- ${issue}`),
    'Return one raw JSON object only, with no markdown fences or prose outside it:',
    '{"reply_text":"<conversational text only>","action_claims":[{"receipt_id":"<same-turn action_receipt.receipt_id>","claim_kind":"<action_receipt.effect_kind>"}]}',
    'Only reference same-turn ok action_receipt ids returned by tools. Never claim an action without a matching receipt, and never put action completion assertions in reply_text.',
    ...(receiptLines.length > 0
      ? ['Same-turn receipts available (runtime-generated, never invent others):', ...receiptLines]
      : []),
    '</turn_response_correction>',
  ].join('\n');
}

export function renderActionReceiptSegment(receipt: ActionReceipt): string {
  if (Object.hasOwn(SAFE_SUMMARY_COPY, receipt.safe_summary_key)) {
    return SAFE_SUMMARY_COPY[receipt.safe_summary_key] ?? '';
  }
  // Unknown safe_summary_key from an unexpected source must still fail safe by status.
  if (receipt.status === 'failed') return SAFE_SUMMARY_COPY['action_failed'] ?? '';
  if (receipt.status === 'awaiting_approval') return SAFE_SUMMARY_COPY['action_pending'] ?? '';
  if (receipt.tool_name === 'present_media' || receipt.tool_name === 'present_question') return '';
  return SAFE_SUMMARY_COPY['action_done'] ?? '';
}

export function renderRuntimeConfirmationSegment(receipts: readonly ActionReceipt[]): string {
  const lines: string[] = [];
  for (const receipt of receipts) {
    const text = renderActionReceiptSegment(receipt);
    if (text && !lines.includes(text)) lines.push(text);
  }
  return lines.join('\n');
}

export function formatFinalTurnReply(
  replyText: string,
  receipts: readonly ActionReceipt[],
): string {
  const cleanReply = replyText.trim();
  const confirmation = renderRuntimeConfirmationSegment(receipts);
  if (!confirmation) return cleanReply;
  if (cleanReply.includes(confirmation)) return cleanReply;
  return cleanReply ? `${cleanReply}\n\n${confirmation}` : confirmation;
}

export function buildSafeTurnFallback(receipts: readonly ActionReceipt[]): string {
  const segment = renderRuntimeConfirmationSegment(receipts);
  if (segment) return segment;
  if (receipts.some((receipt) => receipt.tool_name === 'present_media')) {
    return '已经呈现在对话里了。';
  }
  if (receipts.some((receipt) => receipt.tool_name === 'present_question')) {
    return '卡片已经放在下面了。';
  }
  if (receipts.length > 0) return '已经照你的意思处理好了。';
  return '抱歉，这次没能整理好回复，请再跟我说一次。';
}
