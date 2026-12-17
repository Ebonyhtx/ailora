import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  canonicalSpendFingerprint,
  type ApprovalRecord,
  type CheckpointSpend,
} from '@ailora/protocol';
import {
  CheckpointStore,
  updateApprovalCardMessageInTx,
  writeApprovalCardInTx,
  type ApprovalGate,
} from '../approval/index.js';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import { parseRunRecoveryState, type RunStore } from '../orchestrator/index.js';

export interface ApprovalLifecycleDeps {
  readonly db: DatabaseSync;
  readonly runStore: RunStore;
  readonly approvalGate: ApprovalGate;
}

function latestRunCheckpointState(db: DatabaseSync, runId: string): Record<string, unknown> | null {
  const row = db
    .prepare(
      `SELECT state_json FROM run_checkpoints
       WHERE run_id = ? ORDER BY rowid DESC LIMIT 1`,
    )
    .get(runId) as { state_json: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.state_json) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function insertRunCheckpointStateInTx(
  db: DatabaseSync,
  run: {
    readonly id: string;
    readonly current_round: number;
    readonly durability: string;
  },
  state: Record<string, unknown>,
  nextStep: string,
  nowIso: string,
): void {
  const parent = db
    .prepare(
      `SELECT checkpoint_id FROM run_checkpoints WHERE run_id = ? ORDER BY rowid DESC LIMIT 1`,
    )
    .get(run.id) as { checkpoint_id: string } | undefined;
  db.prepare(
    `INSERT INTO run_checkpoints (
       checkpoint_id, run_id, parent_id, step_index, durability, state_json, next_step, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    `chk_${randomUUID()}`,
    run.id,
    parent?.checkpoint_id ?? null,
    run.current_round,
    run.durability,
    JSON.stringify(state),
    nextStep,
    nowIso,
  );
  db.prepare('UPDATE runs SET updated_at = ? WHERE id = ?').run(nowIso, run.id);
}

/**
 * D4: dismisses an expired approval card from the waiting queue without approving/denying or
 * changing the run. Approval status stays `expired`; dismissal is persisted for reloads.
 */
export function dismissExpiredApproval(
  deps: ApprovalLifecycleDeps,
  input: {
    readonly approvalId: string;
    readonly actorDeviceId: string;
    readonly nowMs?: number | undefined;
  },
): ApprovalRecord {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  return withImmediateTx(deps.db, () => {
    let approval = deps.approvalGate.getById(input.approvalId);
    if (!approval) {
      throw new AiloraError('ERR_NOT_FOUND', `Approval "${input.approvalId}" not found`);
    }
    if (approval.dismissed_at) return approval;
    if (
      approval.status === 'pending' &&
      approval.expires_at &&
      nowMs >= Date.parse(approval.expires_at)
    ) {
      deps.approvalGate.expireStaleApprovals(nowMs);
      approval = deps.approvalGate.getById(input.approvalId);
      if (!approval) {
        throw new AiloraError('ERR_NOT_FOUND', `Approval "${input.approvalId}" not found`);
      }
    }
    if (approval.status !== 'expired') {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Approval "${approval.id}" is ${approval.status} and cannot be dismissed`,
      );
    }
    const cardRow = deps.db
      .prepare('SELECT card_message_id FROM approvals WHERE id = ?')
      .get(approval.id) as { card_message_id: string } | undefined;
    deps.db
      .prepare(
        `UPDATE approvals
         SET dismissed_at = ?, dismissed_by_device_id = ?
         WHERE id = ? AND dismissed_at IS NULL`,
      )
      .run(nowIso, input.actorDeviceId, approval.id);
    if (cardRow?.card_message_id) {
      updateApprovalCardMessageInTx(
        deps.db,
        cardRow.card_message_id,
        { dismissed_at: nowIso, dismissed_by_device_id: input.actorDeviceId },
        nowIso,
      );
    }
    appendAuditLog(deps.db, {
      actor: input.actorDeviceId,
      plane: 'approval',
      action: 'approval.dismissed',
      targetRef: approval.id,
      metadata: {
        run_id: approval.run_id ?? null,
        device_id: input.actorDeviceId,
        previous_status: 'expired',
      },
      timestamp: nowIso,
    });
    appendEventLog(deps.db, {
      eventType: 'approval.dismissed',
      entityType: 'approval',
      entityId: approval.id,
      payload: {
        approval_id: approval.id,
        run_id: approval.run_id ?? null,
        dismissed_at: nowIso,
        dismissed_by_device_id: input.actorDeviceId,
      },
      createdAt: nowIso,
    });
    const updated = deps.approvalGate.getById(approval.id);
    if (!updated) throw new AiloraError('ERR_TX_INVARIANT', 'Failed to reload dismissed approval');
    return updated;
  });
}

/**
 * D4/D11/D12: reissues an expired pending approval as a fresh 15-minute pending approval/card
 * when the linked run is still waiting. Old row stays expired; for merged spend approvals the
 * spend checkpoint remains approved and the new payment approval is bound to the same
 * checkpoint/fingerprint (payment-confirmation-only reissue).
 */
export function reissueExpiredApproval(
  deps: ApprovalLifecycleDeps,
  input: {
    readonly approvalId: string;
    readonly actorDeviceId: string;
    readonly nowMs?: number | undefined;
  },
): { readonly approval: ApprovalRecord; readonly original_approval_id: string } {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  return withImmediateTx(deps.db, () => {
    let old = deps.approvalGate.getById(input.approvalId);
    if (!old) {
      throw new AiloraError('ERR_NOT_FOUND', `Approval "${input.approvalId}" not found`);
    }
    if (old.status === 'pending' && old.expires_at && nowMs >= Date.parse(old.expires_at)) {
      deps.approvalGate.expireStaleApprovals(nowMs);
      old = deps.approvalGate.getById(input.approvalId);
      if (!old) {
        throw new AiloraError('ERR_NOT_FOUND', `Approval "${input.approvalId}" not found`);
      }
    }
    if (old.status !== 'expired') {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Approval "${old.id}" is ${old.status} and cannot be reissued`,
      );
    }
    const existingReissue = deps.db
      .prepare(
        `SELECT id, status FROM approvals
         WHERE reissued_from_approval_id = ? AND status IN ('pending', 'approved')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(old.id) as { id: string; status: string } | undefined;
    if (existingReissue) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Approval "${old.id}" was already reissued as "${existingReissue.id}"`,
        { details: { existing_approval_id: existingReissue.id } },
      );
    }
    if (!old.run_id) {
      throw new AiloraError('ERR_CONFLICT', 'Approval has no linked run and cannot be reissued');
    }
    const run = deps.runStore.requireRun(old.run_id);
    const recovery = parseRunRecoveryState(run.recovery_state_json);
    const waiting =
      run.status === 'awaiting_approval' ||
      (run.status === 'interrupted' && recovery.previous_status === 'awaiting_approval');
    if (!waiting) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Run "${run.id}" is ${run.status} and is no longer waiting for this approval`,
        { details: { run_ended: true, run_status: run.status } },
      );
    }
    const latestState = latestRunCheckpointState(deps.db, run.id);
    if (
      latestState &&
      typeof latestState['approval_id'] === 'string' &&
      latestState['approval_id'] !== old.id
    ) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'This approval is no longer the current waiting confirmation',
        { details: { run_ended: false, current_approval_id: latestState['approval_id'] } },
      );
    }

    const checkpointStore = new CheckpointStore(deps.db);
    let boundCheckpointId: string | null = null;
    let boundFingerprint: string | null = null;
    let paymentReconfirm = false;
    let boundSpend: CheckpointSpend | undefined;
    if (old.checkpoint_id) {
      const checkpoint = checkpointStore.getRowById(old.checkpoint_id);
      if (
        !checkpoint ||
        checkpoint.run_id !== run.id ||
        checkpoint.kind !== 'spend' ||
        checkpoint.status !== 'approved' ||
        checkpoint.consumed_at !== null
      ) {
        throw new AiloraError(
          'ERR_CONFLICT',
          'The spend checkpoint bound to this approval is no longer valid; a new confirmation is required',
          { details: { run_ended: true, checkpoint_invalid: true } },
        );
      }
      const record = checkpointStore.getById(checkpoint.id);
      const fingerprint =
        old.spend_fingerprint ??
        checkpoint.spend_fingerprint ??
        (record?.spend ? canonicalSpendFingerprint(record.spend) : null);
      if (
        !fingerprint ||
        (checkpoint.spend_fingerprint !== null && checkpoint.spend_fingerprint !== fingerprint) ||
        (record?.spend && canonicalSpendFingerprint(record.spend) !== fingerprint)
      ) {
        throw new AiloraError(
          'ERR_CONFLICT',
          'The spend checkpoint fingerprint no longer matches this payment',
          { details: { run_ended: true, checkpoint_invalid: true } },
        );
      }
      boundCheckpointId = checkpoint.id;
      boundFingerprint = fingerprint;
      paymentReconfirm = true;
      boundSpend = record?.spend;
    }

    const cardMessageId = `msg_${randomUUID()}`;
    const newApproval = deps.approvalGate.createPendingApproval({
      runId: run.id,
      cardMessageId,
      connector: old.connector,
      destination: old.destination,
      useCase: old.use_case,
      impactSummary: old.impact_summary,
      scriptPreview: old.script_preview ?? null,
      scope: boundCheckpointId ? 'once' : old.scope,
      riskTier: old.risk_tier,
      checkpointId: boundCheckpointId,
      spendFingerprint: boundFingerprint,
      reissuedFromApprovalId: old.id,
      nowMs,
    });
    writeApprovalCardInTx(deps.db, {
      threadId: run.thread_id,
      runId: run.id,
      cardMessageId,
      approvalId: newApproval.id,
      title: paymentReconfirm ? '支付确认已过期' : old.impact_summary,
      prompt: paymentReconfirm
        ? `${old.impact_summary}（支付确认已过期，重新确认本次支付：同一目标、金额与币种，15 分钟内有效）`
        : old.impact_summary,
      connector: old.connector,
      destination: old.destination,
      riskTier: old.risk_tier,
      scope: boundCheckpointId ? 'once' : old.scope,
      expiresAt: newApproval.expires_at,
      useCase: old.use_case,
      scriptPreview: old.script_preview ?? null,
      ...(boundCheckpointId
        ? {
            checkpointId: boundCheckpointId,
            spendFingerprint: boundFingerprint,
            paymentReconfirm: true,
            previousApprovalId: old.id,
            ...(boundSpend ? { spend: boundSpend } : {}),
          }
        : {}),
    });
    if (boundCheckpointId) {
      checkpointStore.linkApproval(boundCheckpointId, newApproval.id, nowMs);
    }
    const oldCardRow = deps.db
      .prepare('SELECT card_message_id FROM approvals WHERE id = ?')
      .get(old.id) as { card_message_id: string } | undefined;
    if (oldCardRow?.card_message_id) {
      updateApprovalCardMessageInTx(
        deps.db,
        oldCardRow.card_message_id,
        {
          status: 'reissued',
          reissued_as: newApproval.id,
          superseded_at: nowIso,
        },
        nowIso,
      );
    }
    insertRunCheckpointStateInTx(
      deps.db,
      run,
      {
        awaiting: 'approval',
        approval_id: newApproval.id,
        approval_request: {
          connector: newApproval.connector,
          destination: newApproval.destination,
          use_case: newApproval.use_case,
          impact_summary: newApproval.impact_summary,
          risk_tier: newApproval.risk_tier,
          allowed_scopes: [newApproval.scope],
        },
        ...(boundCheckpointId
          ? {
              checkpoint_id: boundCheckpointId,
              spend_fingerprint: boundFingerprint,
              payment_reconfirm: true,
            }
          : {}),
      },
      'awaiting_approval',
      nowIso,
    );
    appendEventLog(deps.db, {
      eventType: 'run.updated',
      entityType: 'run',
      entityId: run.id,
      payload: {
        run_id: run.id,
        phase: 'approval_reissued',
        approval_id: newApproval.id,
        original_approval_id: old.id,
        ...(boundCheckpointId ? { checkpoint_id: boundCheckpointId } : {}),
      },
      createdAt: nowIso,
    });
    appendAuditLog(deps.db, {
      actor: input.actorDeviceId,
      plane: 'approval',
      action: 'approval.reissued',
      targetRef: newApproval.id,
      metadata: {
        run_id: run.id,
        original_approval_id: old.id,
        ...(boundCheckpointId
          ? {
              checkpoint_id: boundCheckpointId,
              spend_fingerprint: boundFingerprint,
              payment_reconfirm: true,
            }
          : {}),
      },
      timestamp: nowIso,
    });
    return { approval: newApproval, original_approval_id: old.id };
  });
}
