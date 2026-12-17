import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  CheckpointEvidenceRefSchema,
  CheckpointSpendSchema,
  HumanCheckpointRecordSchema,
  HumanCheckpointRequestSchema,
  canonicalSpendFingerprint,
  type ApprovalScope,
  type CheckpointEvidenceRef,
  type CheckpointSpend,
  type HumanCheckpointRecord,
  type HumanCheckpointRequest,
  type RiskTier,
} from '@ailora/protocol';
import { appendAuditLog, appendEventLog, withImmediateTxIfNeeded } from '../db/index.js';

export interface HumanCheckpointRow {
  id: string;
  run_id: string;
  thread_id: string;
  card_message_id: string;
  checkpoint_key: string | null;
  kind: HumanCheckpointRequest['kind'];
  title: string;
  prompt: string;
  evidence_json: string;
  allow_comment: number;
  status: HumanCheckpointRecord['status'];
  decision_comment: string | null;
  decided_by_device_id: string | null;
  decided_at: string | null;
  consumed_at: string | null;
  spend_json: string;
  payment_request_json: string;
  spend_fingerprint: string | null;
  linked_approval_id: string | null;
  injected_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CheckpointPaymentRequest {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
  readonly impact_summary: string;
  readonly script_preview?: string | undefined;
  readonly risk_tier: RiskTier;
  readonly allowed_scopes?: readonly ApprovalScope[] | undefined;
}

export interface SpendActionFacts {
  readonly amount?: number | undefined;
  readonly currency?: string | undefined;
  readonly target?: string | undefined;
  readonly quote_ref?: string | undefined;
  readonly balance_text?: string | undefined;
}

const SPEND_USE_CASE_RE = /(?:payment|purchase|checkout|spend|\bpay\b|\bbuy\b)/i;

export function isSpendLikeUseCase(useCase: string): boolean {
  return SPEND_USE_CASE_RE.test(useCase.trim());
}

function parseEvidenceJson(raw: string): CheckpointEvidenceRef[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const result = CheckpointEvidenceRefSchema.array().max(12).safeParse(parsed);
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

function parseSpendJson(raw: string): CheckpointSpend | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    if (Object.keys(parsed as Record<string, unknown>).length === 0) return undefined;
    const result = CheckpointSpendSchema.safeParse(parsed);
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

export function parsePaymentRequestJson(raw: string): CheckpointPaymentRequest | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj['connector'] !== 'string' ||
      typeof obj['destination'] !== 'string' ||
      typeof obj['use_case'] !== 'string' ||
      typeof obj['impact_summary'] !== 'string'
    ) {
      return null;
    }
    const risk = obj['risk_tier'];
    const riskTier: RiskTier =
      risk === 'low' || risk === 'medium' || risk === 'high' ? risk : 'high';
    const scopes = Array.isArray(obj['allowed_scopes'])
      ? (obj['allowed_scopes'].filter(
          (s): s is ApprovalScope => s === 'once' || s === 'run' || s === 'always',
        ) as ApprovalScope[])
      : undefined;
    return {
      connector: obj['connector'],
      destination: obj['destination'],
      use_case: obj['use_case'],
      impact_summary: obj['impact_summary'],
      ...(typeof obj['script_preview'] === 'string'
        ? { script_preview: obj['script_preview'] }
        : {}),
      risk_tier: riskTier,
      ...(scopes && scopes.length > 0 ? { allowed_scopes: scopes } : {}),
    };
  } catch {
    return null;
  }
}

export function rowToCheckpointRecord(row: HumanCheckpointRow): HumanCheckpointRecord {
  const spend = parseSpendJson(row.spend_json);
  return HumanCheckpointRecordSchema.parse({
    id: row.id,
    run_id: row.run_id,
    thread_id: row.thread_id,
    checkpoint_key: row.checkpoint_key,
    kind: row.kind,
    title: row.title,
    prompt: row.prompt,
    evidence: parseEvidenceJson(row.evidence_json),
    allow_comment: row.allow_comment === 1,
    status: row.status,
    decision_comment: row.decision_comment,
    decided_by_device_id: row.decided_by_device_id,
    decided_at: row.decided_at,
    consumed_at: row.consumed_at,
    ...(spend ? { spend } : {}),
    spend_fingerprint: row.spend_fingerprint,
    linked_approval_id: row.linked_approval_id,
    injected_at: row.injected_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

export type CheckpointDisplayRecord = HumanCheckpointRecord & {
  readonly merged_payment: boolean;
  readonly payment_request?: CheckpointPaymentRequest;
  readonly payment_approval: Record<string, unknown> | null;
};

/**
 * Extends a checkpoint row with D12 merged-payment display facts read from the checkpoint row
 * and its card message payload. Used by request/footprint detail surfaces so a merged
 * spend+payment checkpoint always renders payment facts and the payment-labelled action.
 */
export function enrichCheckpointRecordForDisplay(
  db: DatabaseSync,
  row: HumanCheckpointRow,
): CheckpointDisplayRecord {
  const rec = rowToCheckpointRecord(row);
  const paymentRequest = parsePaymentRequestJson(row.payment_request_json);
  const cardRow = db
    .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
    .get(row.card_message_id) as { content_json: string } | undefined;
  let card: Record<string, unknown> = {};
  if (cardRow?.content_json) {
    try {
      const parsed = JSON.parse(cardRow.content_json) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        card = parsed as Record<string, unknown>;
      }
    } catch {
      card = {};
    }
  }
  const rawApproval = card['payment_approval'];
  const paymentApproval =
    rawApproval && typeof rawApproval === 'object' && !Array.isArray(rawApproval)
      ? (rawApproval as Record<string, unknown>)
      : paymentRequest
        ? {
            connector: paymentRequest.connector,
            destination: paymentRequest.destination,
            use_case: paymentRequest.use_case,
            impact_summary: paymentRequest.impact_summary,
            risk_tier: 'high',
            scope: 'once',
            ttl_minutes: 15,
          }
        : null;
  return {
    ...rec,
    merged_payment: Boolean(paymentRequest),
    ...(paymentRequest ? { payment_request: paymentRequest } : {}),
    payment_approval: paymentApproval,
  };
}

export interface CreatePendingCheckpointInput {
  readonly runId: string;
  readonly threadId: string;
  readonly cardMessageId: string;
  readonly request: HumanCheckpointRequest;
  readonly paymentRequest?: CheckpointPaymentRequest | null | undefined;
  readonly mergedPayment?: boolean | undefined;
  readonly spendFingerprint?: string | null | undefined;
  readonly nowMs?: number | undefined;
}

export interface CreatePendingCheckpointResult {
  readonly checkpoint: HumanCheckpointRow;
  readonly record: HumanCheckpointRecord;
  readonly reused: boolean;
}

export interface SpendGateTuple {
  readonly connector: string;
  readonly destination: string;
  readonly use_case: string;
}

export type SpendGateResolution =
  | { readonly status: 'missing' }
  | {
      readonly status: 'approved_spend_only';
      readonly checkpoint: HumanCheckpointRow;
      readonly spend: CheckpointSpend;
      readonly fingerprint: string;
    }
  | {
      readonly status: 'approved_with_payment';
      readonly checkpoint: HumanCheckpointRow;
      readonly spend: CheckpointSpend;
      readonly fingerprint: string;
      readonly paymentRequest: CheckpointPaymentRequest;
      readonly approvalId: string;
    }
  | {
      readonly status: 'payment_expired';
      readonly checkpoint: HumanCheckpointRow;
      readonly spend: CheckpointSpend;
      readonly fingerprint: string;
      readonly paymentRequest: CheckpointPaymentRequest | null;
      readonly previousApprovalId: string;
    }
  | {
      readonly status: 'payment_pending';
      readonly checkpoint: HumanCheckpointRow;
      readonly spend: CheckpointSpend;
      readonly fingerprint: string;
      readonly paymentRequest: CheckpointPaymentRequest;
      readonly approvalId: string;
    };

interface ApprovalBindingRow {
  id: string;
  connector: string;
  destination: string;
  use_case: string;
  scope: ApprovalScope;
  risk_tier: RiskTier;
  status: string;
  expires_at: string | null;
  consumed_at: string | null;
  checkpoint_id: string | null;
  spend_fingerprint: string | null;
}

export function buildSpendCheckpointRequest(
  facts: SpendActionFacts,
  context: { readonly impactSummary: string; readonly title?: string | undefined },
): HumanCheckpointRequest {
  const spend: Record<string, unknown> = {};
  if (typeof facts.amount === 'number' && Number.isFinite(facts.amount) && facts.amount > 0) {
    spend['amount'] = Math.round(facts.amount * 1_000_000) / 1_000_000;
  }
  if (facts.currency?.trim()) spend['currency'] = facts.currency.trim().toUpperCase().slice(0, 8);
  if (facts.target?.trim()) spend['target'] = facts.target.trim().slice(0, 240);
  if (facts.quote_ref?.trim()) spend['quote_ref'] = facts.quote_ref.trim().slice(0, 240);
  if (facts.balance_text?.trim()) spend['balance_text'] = facts.balance_text.trim().slice(0, 120);
  const parsedSpend = CheckpointSpendSchema.safeParse(spend);
  if (!parsedSpend.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid spend facts for human checkpoint');
  }
  const fingerprint = canonicalSpendFingerprint(parsedSpend.data);
  const keyHash = createHash('sha256').update(fingerprint).digest('hex').slice(0, 16);
  const amountText =
    parsedSpend.data.amount !== undefined
      ? `${parsedSpend.data.currency ?? ''} ${parsedSpend.data.amount}`.trim()
      : '';
  const title =
    context.title?.trim() || (amountText ? `确认花费 ${amountText}` : '确认是否继续这项花费');
  const prompt = `这一步会实际产生花费或支付（${context.impactSummary.slice(0, 240)}），需要你确认后才会继续。`;
  return HumanCheckpointRequestSchema.parse({
    checkpoint_key: `spend:${keyHash}`,
    kind: 'spend',
    title: title.slice(0, 120),
    prompt: prompt.slice(0, 1200),
    evidence: [],
    allow_comment: true,
    spend: parsedSpend.data,
  });
}

export class CheckpointStore {
  constructor(private readonly db: DatabaseSync) {}

  getDatabase(): DatabaseSync {
    return this.db;
  }

  getRowById(id: string): HumanCheckpointRow | null {
    const row = this.db.prepare('SELECT * FROM human_checkpoints WHERE id = ?').get(id) as
      HumanCheckpointRow | undefined;
    return row ?? null;
  }

  getById(id: string): HumanCheckpointRecord | null {
    const row = this.getRowById(id);
    return row ? rowToCheckpointRecord(row) : null;
  }

  getRowByCardMessageId(cardMessageId: string): HumanCheckpointRow | null {
    const row = this.db
      .prepare('SELECT * FROM human_checkpoints WHERE card_message_id = ?')
      .get(cardMessageId) as HumanCheckpointRow | undefined;
    return row ?? null;
  }

  listRowsByRun(runId: string): HumanCheckpointRow[] {
    return this.db
      .prepare(
        'SELECT * FROM human_checkpoints WHERE run_id = ? ORDER BY created_at ASC, rowid ASC',
      )
      .all(runId) as unknown as HumanCheckpointRow[];
  }

  listByRun(runId: string): HumanCheckpointRecord[] {
    return this.listRowsByRun(runId).map(rowToCheckpointRecord);
  }

  listByThread(threadId: string): HumanCheckpointRecord[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM human_checkpoints WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 200',
      )
      .all(threadId) as unknown as HumanCheckpointRow[];
    return rows.map(rowToCheckpointRecord);
  }

  latestPendingForRun(runId: string): HumanCheckpointRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM human_checkpoints
         WHERE run_id = ? AND status = 'pending'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(runId) as HumanCheckpointRow | undefined;
    return row ?? null;
  }

  hasPendingForRun(runId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS present FROM human_checkpoints WHERE run_id = ? AND status = 'pending' LIMIT 1",
      )
      .get(runId) as { present: number } | undefined;
    return Boolean(row);
  }

  findPendingByKey(
    runId: string,
    checkpointKey: string | null | undefined,
  ): HumanCheckpointRow | null {
    if (!checkpointKey) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM human_checkpoints
         WHERE run_id = ? AND checkpoint_key = ? AND status = 'pending'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(runId, checkpointKey) as HumanCheckpointRow | undefined;
    return row ?? null;
  }

  createPendingWithCard(input: CreatePendingCheckpointInput): CreatePendingCheckpointResult {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const existing = this.findPendingByKey(input.runId, input.request.checkpoint_key);
      if (existing) {
        return {
          checkpoint: existing,
          record: rowToCheckpointRecord(existing),
          reused: true,
        };
      }

      const id = `chk_${randomUUID()}`;
      const evidence = input.request.evidence;
      const spendJson = JSON.stringify(input.request.spend ?? {});
      const computedFingerprint =
        input.request.kind === 'spend' && input.request.spend
          ? canonicalSpendFingerprint(input.request.spend)
          : null;
      const spendFingerprint = computedFingerprint ?? input.spendFingerprint ?? null;
      const mergedPayment = Boolean(input.mergedPayment && input.paymentRequest);
      const paymentRequestJson = mergedPayment ? JSON.stringify(input.paymentRequest) : '{}';

      this.db
        .prepare(
          `INSERT INTO human_checkpoints (
             id, run_id, thread_id, card_message_id, checkpoint_key, kind, title, prompt,
             evidence_json, allow_comment, status, spend_json, payment_request_json,
             spend_fingerprint, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.runId,
          input.threadId,
          input.cardMessageId,
          input.request.checkpoint_key ?? null,
          input.request.kind,
          input.request.title,
          input.request.prompt,
          JSON.stringify(evidence),
          input.request.allow_comment ? 1 : 0,
          spendJson,
          paymentRequestJson,
          spendFingerprint,
          nowIso,
          nowIso,
        );

      const payload: Record<string, unknown> = {
        id: input.cardMessageId,
        kind: 'checkpoint',
        card_kind: 'checkpoint',
        checkpoint_id: id,
        checkpoint_kind: input.request.kind,
        checkpoint_key: input.request.checkpoint_key ?? null,
        run_id: input.runId,
        thread_id: input.threadId,
        title: input.request.title,
        prompt: input.request.prompt,
        evidence,
        allow_comment: input.request.allow_comment,
        status: 'pending',
        created_at: nowIso,
        expires_at: null,
      };
      if (input.request.spend) payload['spend'] = input.request.spend;
      if (mergedPayment && input.paymentRequest) {
        payload['merged_payment'] = true;
        payload['spend_fingerprint'] = spendFingerprint;
        payload['payment_approval'] = {
          connector: input.paymentRequest.connector,
          destination: input.paymentRequest.destination,
          use_case: input.paymentRequest.use_case,
          impact_summary: input.paymentRequest.impact_summary,
          risk_tier: 'high',
          scope: 'once',
          ttl_minutes: 15,
        };
      } else {
        payload['merged_payment'] = false;
        payload['payment_approval'] = null;
      }
      if (spendFingerprint) payload['spend_fingerprint'] = spendFingerprint;

      this.db
        .prepare(
          `INSERT INTO messages (
             id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
           ) VALUES (?, ?, 'card', ?, NULL, ?, 1, ?)`,
        )
        .run(input.cardMessageId, input.threadId, JSON.stringify(payload), input.runId, nowIso);

      appendEventLog(this.db, {
        eventType: 'message.created',
        entityType: 'message',
        entityId: input.cardMessageId,
        payload: {
          message_id: input.cardMessageId,
          thread_id: input.threadId,
          role: 'card',
          content: payload,
        },
        createdAt: nowIso,
      });
      appendEventLog(this.db, {
        eventType: 'card.updated',
        entityType: 'checkpoint',
        entityId: id,
        payload: {
          checkpoint_id: id,
          message_id: input.cardMessageId,
          thread_id: input.threadId,
          run_id: input.runId,
          status: 'pending',
        },
        createdAt: nowIso,
      });
      appendAuditLog(this.db, {
        actor: 'system:human-checkpoint',
        plane: 'approval',
        action: 'checkpoint.created',
        targetRef: id,
        metadata: {
          run_id: input.runId,
          kind: input.request.kind,
          checkpoint_key: input.request.checkpoint_key ?? null,
          merged_payment: mergedPayment,
          spend_fingerprint: spendFingerprint,
        },
        timestamp: nowIso,
      });

      const row = this.getRowById(id);
      if (!row) throw new AiloraError('ERR_TX_INVARIANT', 'Failed to reload created checkpoint');
      return { checkpoint: row, record: rowToCheckpointRecord(row), reused: false };
    });
  }

  applyDecision(input: {
    readonly checkpoint: HumanCheckpointRow;
    readonly status: 'approved' | 'changes_requested' | 'rejected';
    readonly decisionComment: string | null;
    readonly decidedByDeviceId: string;
    readonly nowMs?: number | undefined;
    readonly linkedApprovalId?: string | null | undefined;
  }): HumanCheckpointRow {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const res = this.db
        .prepare(
          `UPDATE human_checkpoints
           SET status = ?, decision_comment = ?, decided_by_device_id = ?, decided_at = ?,
               linked_approval_id = COALESCE(?, linked_approval_id), updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(
          input.status,
          input.decisionComment,
          input.decidedByDeviceId,
          nowIso,
          input.linkedApprovalId ?? null,
          nowIso,
          input.checkpoint.id,
        );
      if (res.changes !== 1) {
        throw new AiloraError('ERR_CONFLICT', 'Checkpoint is no longer pending');
      }
      this.updateCheckpointCardMessageInTx(input.checkpoint.card_message_id, {
        status: input.status,
        decision_comment: input.decisionComment,
        decided_at: nowIso,
        ...(input.linkedApprovalId ? { linked_approval_id: input.linkedApprovalId } : {}),
      });
      appendEventLog(this.db, {
        eventType: 'card.updated',
        entityType: 'checkpoint',
        entityId: input.checkpoint.id,
        payload: {
          checkpoint_id: input.checkpoint.id,
          message_id: input.checkpoint.card_message_id,
          thread_id: input.checkpoint.thread_id,
          run_id: input.checkpoint.run_id,
          status: input.status,
          message_state: 'resolved',
        },
        createdAt: nowIso,
      });
      const updated = this.getRowById(input.checkpoint.id);
      if (!updated)
        throw new AiloraError('ERR_TX_INVARIANT', 'Failed to reload decided checkpoint');
      return updated;
    });
  }

  updateCheckpointCardMessageInTx(cardMessageId: string, patch: Record<string, unknown>): void {
    const row = this.db
      .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
      .get(cardMessageId) as { content_json: string } | undefined;
    if (!row) return;
    try {
      const parsed = JSON.parse(row.content_json) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const next = { ...(parsed as Record<string, unknown>), ...patch };
      this.db
        .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
        .run(JSON.stringify(next), cardMessageId);
    } catch {
      // Malformed legacy card payloads are left untouched.
    }
  }

  linkApproval(checkpointId: string, approvalId: string | null, nowMs?: number): void {
    const nowIso = new Date(nowMs ?? Date.now()).toISOString();
    withImmediateTxIfNeeded(this.db, () => {
      this.db
        .prepare('UPDATE human_checkpoints SET linked_approval_id = ?, updated_at = ? WHERE id = ?')
        .run(approvalId, nowIso, checkpointId);
    });
  }

  markConsumed(
    checkpointId: string,
    input: {
      readonly actor?: string | undefined;
      readonly approvalId?: string | null | undefined;
      readonly nowMs?: number | undefined;
    } = {},
  ): HumanCheckpointRow {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const res = this.db
        .prepare(
          `UPDATE human_checkpoints
           SET consumed_at = ?, updated_at = ?
           WHERE id = ? AND status = 'approved' AND consumed_at IS NULL`,
        )
        .run(nowIso, nowIso, checkpointId);
      if (res.changes !== 1) {
        throw new AiloraError(
          'ERR_HUMAN_CHECKPOINT_REQUIRED',
          'Spend checkpoint is no longer valid or was already consumed',
        );
      }
      const row = this.getRowById(checkpointId);
      if (!row) throw new AiloraError('ERR_TX_INVARIANT', 'Failed to reload consumed checkpoint');
      appendAuditLog(this.db, {
        actor: input.actor ?? 'system:approval-authorizer',
        plane: 'approval',
        action: 'checkpoint.consumed',
        targetRef: checkpointId,
        metadata: {
          run_id: row.run_id,
          kind: row.kind,
          spend_fingerprint: row.spend_fingerprint,
          approval_id: input.approvalId ?? row.linked_approval_id ?? null,
        },
        timestamp: nowIso,
      });
      return row;
    });
  }

  markInjected(ids: readonly string[], nowMs?: number): void {
    if (ids.length === 0) return;
    const nowIso = new Date(nowMs ?? Date.now()).toISOString();
    withImmediateTxIfNeeded(this.db, () => {
      const stmt = this.db.prepare(
        'UPDATE human_checkpoints SET injected_at = COALESCE(injected_at, ?), updated_at = ? WHERE id = ?',
      );
      for (const id of ids) stmt.run(nowIso, nowIso, id);
    });
  }

  cancelPendingForRun(
    runId: string,
    input: { readonly reason?: string | undefined; readonly nowMs?: number | undefined } = {},
  ): number {
    const nowMs = input.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    return withImmediateTxIfNeeded(this.db, () => {
      const rows = this.db
        .prepare(
          "SELECT * FROM human_checkpoints WHERE run_id = ? AND status = 'pending' ORDER BY created_at ASC",
        )
        .all(runId) as unknown as HumanCheckpointRow[];
      let count = 0;
      for (const row of rows) {
        this.db
          .prepare(
            `UPDATE human_checkpoints
             SET status = 'cancelled', updated_at = ?
             WHERE id = ? AND status = 'pending'`,
          )
          .run(nowIso, row.id);
        this.updateCheckpointCardMessageInTx(row.card_message_id, {
          status: 'cancelled',
          cancelled_at: nowIso,
        });
        appendEventLog(this.db, {
          eventType: 'card.updated',
          entityType: 'checkpoint',
          entityId: row.id,
          payload: {
            checkpoint_id: row.id,
            message_id: row.card_message_id,
            thread_id: row.thread_id,
            run_id: row.run_id,
            status: 'cancelled',
            message_state: 'resolved',
          },
          createdAt: nowIso,
        });
        appendAuditLog(this.db, {
          actor: 'system:orchestrator',
          plane: 'approval',
          action: 'checkpoint.cancelled',
          targetRef: row.id,
          metadata: {
            run_id: runId,
            reason: input.reason ?? 'run_cancelled',
          },
          timestamp: nowIso,
        });
        count += 1;
      }
      return count;
    });
  }

  /**
   * Evaluates the runtime spend hard gate (ADR-0050 D12): seeks an approved, unconsumed spend
   * checkpoint for the exact server-computed fingerprint and validates any bound payment approval.
   */
  resolveSpendAction(input: {
    readonly runId: string;
    readonly facts: SpendActionFacts;
    readonly expectedTuple?: SpendGateTuple | undefined;
    readonly nowMs?: number | undefined;
  }): SpendGateResolution {
    const nowMs = input.nowMs ?? Date.now();
    const fingerprint = canonicalSpendFingerprint({
      amount: input.facts.amount,
      currency: input.facts.currency,
      target: input.facts.target,
      quote_ref: input.facts.quote_ref,
    });
    const rows = this.db
      .prepare(
        `SELECT * FROM human_checkpoints
         WHERE run_id = ? AND kind = 'spend' AND status = 'approved' AND consumed_at IS NULL
         ORDER BY decided_at DESC, created_at DESC, rowid DESC`,
      )
      .all(input.runId) as unknown as HumanCheckpointRow[];
    for (const row of rows) {
      const spend = parseSpendJson(row.spend_json);
      if (!spend) continue;
      if (row.spend_fingerprint !== fingerprint) continue;
      if (
        row.spend_fingerprint !== null &&
        canonicalSpendFingerprint(spend) !== row.spend_fingerprint
      ) {
        continue;
      }
      const paymentRequest = parsePaymentRequestJson(row.payment_request_json);
      if (paymentRequest && row.linked_approval_id) {
        const approval = this.db
          .prepare('SELECT * FROM approvals WHERE id = ?')
          .get(row.linked_approval_id) as ApprovalBindingRow | undefined;
        if (!approval) continue;
        const expiresMs = approval.expires_at ? Date.parse(approval.expires_at) : NaN;
        const expired =
          approval.status === 'expired' || (Number.isFinite(expiresMs) && nowMs >= expiresMs);
        if (expired) {
          return {
            status: 'payment_expired',
            checkpoint: row,
            spend,
            fingerprint,
            paymentRequest,
            previousApprovalId: approval.id,
          };
        }
        if (approval.status === 'pending') {
          return {
            status: 'payment_pending',
            checkpoint: row,
            spend,
            fingerprint,
            paymentRequest,
            approvalId: approval.id,
          };
        }
        if (approval.status !== 'approved') continue;
        if (approval.consumed_at !== null) continue;
        if (
          approval.checkpoint_id !== row.id ||
          approval.spend_fingerprint !== fingerprint ||
          approval.risk_tier !== 'high' ||
          approval.scope !== 'once'
        ) {
          continue;
        }
        if (input.expectedTuple) {
          const expected = input.expectedTuple;
          if (
            approval.connector.trim().toLowerCase() !== expected.connector.trim().toLowerCase() ||
            approval.destination !== expected.destination ||
            approval.use_case !== expected.use_case
          ) {
            continue;
          }
        }
        return {
          status: 'approved_with_payment',
          checkpoint: row,
          spend,
          fingerprint,
          paymentRequest,
          approvalId: approval.id,
        };
      }
      if (paymentRequest && !row.linked_approval_id) {
        // A merged card must always carry its bound payment approval; fail closed.
        continue;
      }
      return {
        status: 'approved_spend_only',
        checkpoint: row,
        spend,
        fingerprint,
      };
    }
    return { status: 'missing' };
  }
}

export function cancelPendingCheckpointsForRun(
  db: DatabaseSync,
  runId: string,
  options: { readonly reason?: string | undefined; readonly nowMs?: number | undefined } = {},
): number {
  return new CheckpointStore(db).cancelPendingForRun(runId, options);
}
