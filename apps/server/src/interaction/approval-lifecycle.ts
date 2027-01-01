import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  AiloraError,
  DirectMcpProposalSchema,
  canonicalSpendFingerprint,
  type ApprovalRecord,
  type CheckpointSpend,
} from '@ailora/protocol';
import {
  AutonomyGrantStore,
  CheckpointStore,
  parseApprovalActionContext,
  parseApprovalOffers,
  updateApprovalCardMessageInTx,
  writeApprovalCardInTx,
  type ApprovalGate,
} from '../approval/index.js';
import {
  McpServerStore,
  PluginService,
  appendAuditLog,
  appendEventLog,
  onImmediateTxCommit,
  withImmediateTx,
  withImmediateTxIfNeeded,
} from '../db/index.js';
import { parseRunRecoveryState, type RunRow, type RunStore } from '../orchestrator/index.js';

export interface ApprovalLifecycleDeps {
  readonly db: DatabaseSync;
  readonly runStore: RunStore;
  readonly approvalGate: ApprovalGate;
  readonly deleteSecret?: ((handle: string) => boolean | void) | undefined;
}

/**
 * Clears a one-time MCP elicitation vault handle for an approval that can no longer be retried
 * (expired, dismissed, cancelled, revoked, or reissued). The secret is deleted after tx commit;
 * the content_handle pointer is retained until deletion succeeds so maintenance can retry.
 */
export function cleanupElicitationSecretForApproval(
  deps: Pick<ApprovalLifecycleDeps, 'db' | 'deleteSecret'>,
  approvalId: string,
  nowIso = new Date().toISOString(),
): void {
  withImmediateTxIfNeeded(deps.db, () => {
    const row = deps.db
      .prepare('SELECT content_handle FROM approval_elicitation_context WHERE approval_id = ?')
      .get(approvalId) as { content_handle: string | null } | undefined;
    if (!row) return;
    const handle = row.content_handle;
    deps.db
      .prepare(
        `UPDATE approval_elicitation_context
         SET consumed_at = COALESCE(consumed_at, ?), updated_at = ?
         WHERE approval_id = ?`,
      )
      .run(nowIso, nowIso, approvalId);
    if (handle && deps.deleteSecret) {
      const remove = deps.deleteSecret;
      onImmediateTxCommit(deps.db, () => {
        try {
          remove(handle);
          deps.db
            .prepare(
              `UPDATE approval_elicitation_context
               SET content_handle = NULL, updated_at = ?
               WHERE approval_id = ? AND content_handle = ?`,
            )
            .run(nowIso, approvalId, handle);
        } catch {
          // Retain the pointer so the next maintenance purge retries the vault deletion.
        }
      });
    }
  });
}

function findVisibleDeliveryThread(
  db: DatabaseSync,
  candidate: string | null | undefined,
): string | null {
  if (!candidate) return null;
  const row = db
    .prepare(
      "SELECT id FROM threads WHERE id = ? AND kind IN ('main','branch') AND archived_at IS NULL",
    )
    .get(candidate) as { id: string } | undefined;
  return row?.id ?? null;
}

function readTaskMetaForRun(db: DatabaseSync, runId: string): Record<string, unknown> | null {
  const row = db
    .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
    .get(runId) as { value_json: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value_json) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * ADR-0072: Goal/App workspace runs execute inside hidden `kind = 'workspace'` threads that are
 * excluded from `GET /api/threads`. Before writing a reissued approval card, resolve workspace
 * runs back to their user-visible delivery thread (task_meta.delivery_thread_id -> routine ->
 * goal -> board source run -> checkpoint/original card -> main thread) so the card is visible
 * and actionable in the UI.
 */
function resolveReissueCardThreadId(
  db: DatabaseSync,
  input: {
    readonly run: RunRow;
    readonly oldCardMessageId?: string | null | undefined;
    readonly boundCheckpointId?: string | null | undefined;
  },
): string {
  const runThread = db
    .prepare('SELECT id, kind FROM threads WHERE id = ?')
    .get(input.run.thread_id) as { id: string; kind: string } | undefined;
  if (runThread && runThread.kind !== 'workspace') {
    return runThread.id;
  }

  const taskMeta = readTaskMetaForRun(db, input.run.id);
  const metaDelivery =
    typeof taskMeta?.['delivery_thread_id'] === 'string'
      ? findVisibleDeliveryThread(db, taskMeta['delivery_thread_id'])
      : null;
  if (metaDelivery) return metaDelivery;

  const runLinks = db
    .prepare('SELECT routine_id, goal_id FROM runs WHERE id = ?')
    .get(input.run.id) as { routine_id: string | null; goal_id: string | null } | undefined;

  const routineId =
    runLinks?.routine_id ??
    (typeof taskMeta?.['routine_id'] === 'string' ? taskMeta['routine_id'] : null);
  if (routineId) {
    const routine = db
      .prepare('SELECT thread_id, config_json FROM routines WHERE id = ?')
      .get(routineId) as { thread_id: string; config_json: string } | undefined;
    if (routine) {
      try {
        const cfg = JSON.parse(routine.config_json) as Record<string, unknown>;
        const cfgTarget =
          typeof cfg['target_thread_id'] === 'string'
            ? findVisibleDeliveryThread(db, cfg['target_thread_id'])
            : null;
        if (cfgTarget) return cfgTarget;
      } catch {
        // Ignore malformed routine config and fall back to routine.thread_id.
      }
      const routineThread = findVisibleDeliveryThread(db, routine.thread_id);
      if (routineThread) return routineThread;
    }
  }

  const goalId =
    runLinks?.goal_id ?? (typeof taskMeta?.['goal_id'] === 'string' ? taskMeta['goal_id'] : null);
  const goalRow = goalId
    ? (db.prepare('SELECT thread_id FROM goals WHERE id = ?').get(goalId) as
        { thread_id: string } | undefined)
    : (db
        .prepare('SELECT thread_id FROM goals WHERE workspace_thread_id = ? LIMIT 1')
        .get(input.run.thread_id) as { thread_id: string } | undefined);
  const goalThread = findVisibleDeliveryThread(db, goalRow?.thread_id);
  if (goalThread) return goalThread;

  const boardId = typeof taskMeta?.['board_id'] === 'string' ? taskMeta['board_id'] : null;
  const boardRow = boardId
    ? (db.prepare('SELECT source_run_id FROM boards WHERE id = ?').get(boardId) as
        { source_run_id: string | null } | undefined)
    : (db
        .prepare('SELECT source_run_id FROM boards WHERE workspace_thread_id = ? LIMIT 1')
        .get(input.run.thread_id) as { source_run_id: string | null } | undefined);
  if (boardRow?.source_run_id) {
    const sourceRun = db
      .prepare('SELECT id, thread_id FROM runs WHERE id = ?')
      .get(boardRow.source_run_id) as { id: string; thread_id: string } | undefined;
    if (sourceRun) {
      const directSourceThread = findVisibleDeliveryThread(db, sourceRun.thread_id);
      if (directSourceThread) return directSourceThread;
      const sourceMeta = readTaskMetaForRun(db, sourceRun.id);
      const sourceMetaDelivery =
        typeof sourceMeta?.['delivery_thread_id'] === 'string'
          ? findVisibleDeliveryThread(db, sourceMeta['delivery_thread_id'])
          : null;
      if (sourceMetaDelivery) return sourceMetaDelivery;
    }
  }

  if (input.boundCheckpointId) {
    const cpRow = db
      .prepare('SELECT thread_id FROM human_checkpoints WHERE id = ?')
      .get(input.boundCheckpointId) as { thread_id: string } | undefined;
    const cpThread = findVisibleDeliveryThread(db, cpRow?.thread_id);
    if (cpThread) return cpThread;
  }

  if (input.oldCardMessageId) {
    const oldMsgRow = db
      .prepare('SELECT thread_id FROM messages WHERE id = ?')
      .get(input.oldCardMessageId) as { thread_id: string } | undefined;
    const oldMsgThread = findVisibleDeliveryThread(db, oldMsgRow?.thread_id);
    if (oldMsgThread) return oldMsgThread;
  }

  const mainThread =
    (db.prepare("SELECT id FROM threads WHERE id = 'thread_main' AND kind = 'main'").get() as
      { id: string } | undefined) ??
    (db
      .prepare("SELECT id FROM threads WHERE kind = 'main' ORDER BY created_at ASC LIMIT 1")
      .get() as { id: string } | undefined);
  return mainThread?.id ?? 'thread_main';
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
    cleanupElicitationSecretForApproval(deps, approval.id, nowIso);
    return updated;
  });
}

/**
 * Cancels a pending MCP elicitation approval: records denial, resolves the card, and cancels the
 * linked waiting run so the suspended tool call ends instead of remaining stuck.
 */
export function cancelPendingElicitationApproval(
  deps: ApprovalLifecycleDeps,
  input: {
    readonly approvalId: string;
    readonly actorDeviceId: string;
  },
): ApprovalRecord {
  const nowIso = new Date().toISOString();
  return withImmediateTx(deps.db, () => {
    const approval = deps.approvalGate.getById(input.approvalId);
    if (!approval) {
      throw new AiloraError('ERR_NOT_FOUND', `Approval "${input.approvalId}" not found`);
    }
    if (approval.use_case !== 'mcp_elicitation') {
      throw new AiloraError('ERR_VALIDATION', 'Only MCP elicitation approvals can be cancelled');
    }
    if (approval.status !== 'pending') {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Approval "${approval.id}" is ${approval.status} and cannot be cancelled`,
      );
    }
    const updated = deps.approvalGate.decideApproval(approval.id, {
      decision: 'deny',
      decided_by_device_id: input.actorDeviceId,
    });
    if (updated.run_id) {
      const run = deps.runStore.getRunById(updated.run_id);
      if (run && (run.status === 'awaiting_approval' || run.status === 'interrupted')) {
        deps.runStore.transitionRun(run.id, 'cancelled', {
          reason: 'approval_cancelled',
          acceptanceStatus: 'not_applicable',
        });
      }
    }
    appendAuditLog(deps.db, {
      actor: input.actorDeviceId,
      plane: 'approval',
      action: 'approval.cancelled',
      targetRef: approval.id,
      metadata: { run_id: approval.run_id ?? null, use_case: approval.use_case },
      timestamp: nowIso,
    });
    appendEventLog(deps.db, {
      eventType: 'approval.dismissed',
      entityType: 'approval',
      entityId: approval.id,
      payload: {
        approval_id: approval.id,
        run_id: approval.run_id ?? null,
        cancelled_at: nowIso,
        cancelled_by_device_id: input.actorDeviceId,
      },
      createdAt: nowIso,
    });
    const refreshed = deps.approvalGate.getById(approval.id);
    if (!refreshed)
      throw new AiloraError('ERR_TX_INVARIANT', 'Failed to reload cancelled approval');
    cleanupElicitationSecretForApproval(deps, approval.id, nowIso);
    return refreshed;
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
    const oldContextRow = deps.db
      .prepare('SELECT context_json FROM approvals WHERE id = ?')
      .get(old.id) as { context_json?: string | null } | undefined;
    const oldActionContext = parseApprovalActionContext(oldContextRow?.context_json);
    const oldAutonomyOffers = parseApprovalOffers(oldContextRow?.context_json);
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
      ...(oldAutonomyOffers ? { autonomyOffers: oldAutonomyOffers } : {}),
      ...(oldActionContext ? { actionContext: oldActionContext } : {}),
      nowMs,
    });
    const oldCardRowId = (
      deps.db.prepare('SELECT card_message_id FROM approvals WHERE id = ?').get(old.id) as
        { card_message_id: string } | undefined
    )?.card_message_id;
    const oldElicitationContext =
      old.use_case === 'mcp_elicitation'
        ? (deps.db
            .prepare('SELECT * FROM approval_elicitation_context WHERE approval_id = ?')
            .get(old.id) as
            | {
                plugin_name: string;
                component_key: string;
                server_id: string;
                tool_name: string;
                elicitation_fingerprint: string;
                mode: string | null;
                url: string | null;
                requested_schema_json: string;
                message: string;
              }
            | undefined)
        : undefined;
    let reissuedElicitation: Record<string, unknown> | undefined;
    if (oldElicitationContext) {
      const oldCardRow = oldCardRowId
        ? (deps.db
            .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
            .get(oldCardRowId) as { content_json: string } | undefined)
        : undefined;
      let oldElicitationPayload: Record<string, unknown> = {};
      if (oldCardRow) {
        try {
          const parsedCard = JSON.parse(oldCardRow.content_json) as Record<string, unknown>;
          if (parsedCard['elicitation'] && typeof parsedCard['elicitation'] === 'object') {
            oldElicitationPayload = parsedCard['elicitation'] as Record<string, unknown>;
          }
        } catch {
          oldElicitationPayload = {};
        }
      }
      let requestedSchema: Record<string, unknown> = {
        type: 'object',
        properties: {},
        required: [],
      };
      try {
        const parsed = JSON.parse(oldElicitationContext.requested_schema_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          requestedSchema = parsed as Record<string, unknown>;
        }
      } catch {
        // Keep empty schema projection.
      }
      const message = oldElicitationContext.message || old.impact_summary;
      reissuedElicitation = {
        ...oldElicitationPayload,
        server_id: oldElicitationContext.server_id,
        server_name:
          typeof oldElicitationPayload['server_name'] === 'string'
            ? oldElicitationPayload['server_name']
            : oldElicitationContext.server_id,
        plugin_name: oldElicitationContext.plugin_name,
        component_key: oldElicitationContext.component_key,
        tool_name: oldElicitationContext.tool_name,
        message,
        mode: oldElicitationContext.mode === 'url' ? 'url' : 'form',
        url: oldElicitationContext.url,
        requested_schema: requestedSchema,
        fingerprint: oldElicitationContext.elicitation_fingerprint,
        approval_id: newApproval.id,
        expires_at: newApproval.expires_at,
      };
      deps.db
        .prepare(
          `INSERT INTO approval_elicitation_context (
             approval_id, plugin_name, component_key, server_id, tool_name,
             elicitation_fingerprint, mode, url, requested_schema_json, message,
             content_handle, consumed_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          newApproval.id,
          oldElicitationContext.plugin_name,
          oldElicitationContext.component_key,
          oldElicitationContext.server_id,
          oldElicitationContext.tool_name,
          oldElicitationContext.elicitation_fingerprint,
          oldElicitationContext.mode,
          oldElicitationContext.url,
          oldElicitationContext.requested_schema_json,
          oldElicitationContext.message,
          nowIso,
          nowIso,
        );
    }
    const cardThreadId = resolveReissueCardThreadId(deps.db, {
      run,
      oldCardMessageId: oldCardRowId,
      boundCheckpointId,
    });
    writeApprovalCardInTx(deps.db, {
      threadId: cardThreadId,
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
      ...(reissuedElicitation ? { elicitation: reissuedElicitation } : {}),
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
    cleanupElicitationSecretForApproval(deps, old.id, nowIso);
    return { approval: newApproval, original_approval_id: old.id };
  });
}

const PluginSetupCardParamsSchema = z.object({
  operation: z.enum([
    'install',
    'install_skill',
    'register_mcp',
    'set_enabled',
    'component_set_enabled',
    'remove',
  ]),
  ticket_id: z.string().optional(),
  plugin_name: z.string().optional(),
  expected_manifest_sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  enabled: z.boolean().optional(),
  component_type: z.enum(['skill', 'mcp', 'agent', 'hook', 'unsupported']).optional(),
  component_key: z.string().optional(),
  direct_mcp: DirectMcpProposalSchema.optional(),
});

const PluginComponentApprovalCardParamsSchema = z.object({
  operation: z.literal('component_approval'),
  approval_action: z.enum(['approve', 'revoke']),
  plugin_name: z.string().min(1),
  component_type: z.enum(['skill', 'mcp', 'agent', 'hook', 'unsupported']),
  component_key: z.string().min(1),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  plugin_version: z.string().min(1).max(64).optional(),
});

export interface PluginSetupCardDecisionDeps {
  readonly db: DatabaseSync;
  readonly workspaceDataDir: string;
  readonly deleteSecret?: ((handle: string) => void) | undefined;
  readonly mcpClose?: ((serverId: string) => Promise<void>) | undefined;
  readonly mcpTest?:
    | ((serverId: string) => Promise<{
        readonly ok: true;
        readonly server_id: string;
        readonly name: string;
        readonly transport: string;
        readonly latency_ms: number;
        readonly runtime_status: {
          readonly state: 'connected' | 'idle' | 'disconnected' | 'error';
          readonly last_error?: string | undefined;
          readonly tool_count?: number | undefined;
          readonly last_used_at?: string | undefined;
          readonly connected_at?: string | undefined;
        };
        readonly tools: ReadonlyArray<{ readonly name: string }>;
      }>)
    | undefined;
  readonly flushEvents?: (() => void) | undefined;
}

export interface PluginSetupCardConnectionTestReport {
  readonly tested: boolean;
  readonly ok?: boolean | undefined;
  readonly server_id?: string | undefined;
  readonly state?: string | undefined;
  readonly latency_ms?: number | undefined;
  readonly tool_count?: number | undefined;
  readonly error?: string | undefined;
}

export interface PluginSetupCardDecisionResult {
  readonly ok: true;
  readonly decision: 'confirm' | 'cancel';
  readonly card_id: string;
  readonly plugin_name: string | null;
  readonly operation: string | null;
  readonly applied?: boolean | undefined;
  readonly cancelled?: boolean | undefined;
  readonly result?: unknown;
  readonly connection_test?: PluginSetupCardConnectionTestReport | undefined;
}

export function revokeAndCollectUpgradedPluginMcps(
  db: DatabaseSync,
  beforeMcps: readonly ReturnType<McpServerStore['listServers']>[number][],
  pluginName: string,
  actor: string,
): string[] {
  const afterById = new Map(
    new McpServerStore(db)
      .listServers()
      .filter((srv) => srv.plugin_name === pluginName)
      .map((srv) => [srv.id, srv] as const),
  );
  const grantStore = new AutonomyGrantStore(db);
  const toClose: string[] = [];
  for (const prev of beforeMcps) {
    if (prev.plugin_name !== pluginName) continue;
    const after = afterById.get(prev.id);
    const removed = !after;
    const changedSurface =
      !after ||
      after.manifest_sha256 !== prev.manifest_sha256 ||
      after.approval_state !== 'approved';
    if (removed || changedSurface || !after.enabled) {
      toClose.push(prev.id);
    }
    if (removed || changedSurface) {
      grantStore.revokeForMcpServer(prev.id, actor, Date.now(), 'plugin_upgraded');
    }
  }
  return toClose;
}

/**
 * Shared atomic out-of-band confirmation executor for `plugin_setup` (including ADR-0122
 * `install_skill` and `register_mcp`) and `plugin_component_approval` cards. Invoked by both
 * `POST /api/plugins/setup/:cardId/decide` and `POST /api/approvals/:id/decide`.
 */
export async function decidePluginSetupCard(
  deps: PluginSetupCardDecisionDeps,
  input: {
    readonly cardId: string;
    readonly decision: 'confirm' | 'cancel';
    readonly actor: string;
    readonly approveSandboxShell?: boolean | undefined;
    readonly approvedEgressDomains?: readonly string[] | undefined;
  },
): Promise<PluginSetupCardDecisionResult> {
  const { cardId, decision, actor, approveSandboxShell, approvedEgressDomains } = input;
  const svc = new PluginService(deps.db, deps.workspaceDataDir, {
    ...(deps.deleteSecret ? { deleteSecret: deps.deleteSecret } : {}),
  });

  // Expiring a pending card is a durable state transition; commit it before throwing 409.
  const preCard = deps.db
    .prepare(
      `SELECT id, status, expires_at, message_id FROM interaction_cards
       WHERE id = ? AND card_kind IN ('plugin_setup', 'plugin_component_approval')`,
    )
    .get(cardId) as
    { id: string; status: string; expires_at: string | null; message_id: string } | undefined;
  if (
    preCard &&
    preCard.status === 'pending' &&
    preCard.expires_at &&
    Date.parse(preCard.expires_at) <= Date.now()
  ) {
    const nowIso = new Date().toISOString();
    withImmediateTx(deps.db, () => {
      const update = deps.db
        .prepare(
          `UPDATE interaction_cards SET status = 'expired', resolved_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(nowIso, nowIso, preCard.id);
      if (Number(update.changes) === 1) {
        const msg = deps.db
          .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
          .get(preCard.message_id) as { content_json: string } | undefined;
        if (msg) {
          try {
            const parsed = JSON.parse(msg.content_json) as Record<string, unknown>;
            deps.db
              .prepare('UPDATE messages SET content_json = ? WHERE id = ?')
              .run(JSON.stringify({ ...parsed, status: 'expired' }), preCard.message_id);
          } catch {
            // Preserve malformed legacy card payloads.
          }
        }
      }
    });
    throw new AiloraError('ERR_CONFLICT', 'This plugin card has expired');
  }

  let pluginName: string | null = null;
  let operation: string | null = null;
  let appliedDetail: unknown = null;
  let createdDirectMcpServerId: string | null = null;
  const mcpServerIdsToClose = new Set<string>();

  withImmediateTx(deps.db, () => {
    const card = deps.db
      .prepare(
        `SELECT id, thread_id, message_id, card_kind, questions_json, status, expires_at
         FROM interaction_cards
         WHERE id = ? AND card_kind IN ('plugin_setup', 'plugin_component_approval')`,
      )
      .get(cardId) as
      | {
          id: string;
          thread_id: string;
          message_id: string;
          card_kind: string;
          questions_json: string;
          status: string;
          expires_at: string | null;
        }
      | undefined;
    if (!card) {
      throw new AiloraError('ERR_NOT_FOUND', `Plugin card "${cardId}" not found`);
    }
    if (card.status !== 'pending') {
      throw new AiloraError('ERR_CONFLICT', 'This plugin card was already decided');
    }
    if (card.expires_at && Date.parse(card.expires_at) <= Date.now()) {
      throw new AiloraError('ERR_CONFLICT', 'This plugin card has expired');
    }
    let rawParams: unknown;
    try {
      rawParams = JSON.parse(card.questions_json);
    } catch {
      throw new AiloraError('ERR_VALIDATION', 'Malformed plugin card payload');
    }
    const nowIso = new Date().toISOString();
    if (card.card_kind === 'plugin_setup') {
      const parsed = PluginSetupCardParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        throw new AiloraError('ERR_VALIDATION', 'Invalid plugin setup card payload');
      }
      const params = parsed.data;
      operation = params.operation;
      pluginName = params.plugin_name ?? null;
      if (decision === 'confirm') {
        if (params.operation === 'install' || params.operation === 'install_skill') {
          if (!params.ticket_id) {
            throw new AiloraError('ERR_VALIDATION', 'Plugin install card is missing its ticket');
          }
          const beforeMcps = new McpServerStore(deps.db).listServers();
          const installed = svc.confirmStagedImport(params.ticket_id, 'confirm', actor, nowIso, {
            approvalId: card.id,
            ...(params.operation === 'install_skill'
              ? {
                  approveSkillsOnConfirm: true,
                  expectedManifestSha256: params.expected_manifest_sha256,
                }
              : {}),
            ...(approveSandboxShell !== undefined ? { approveSandboxShell } : {}),
            ...(approvedEgressDomains !== undefined ? { approvedEgressDomains } : {}),
          });
          if ('cancelled' in installed) {
            throw new AiloraError(
              'ERR_INTERNAL',
              'Plugin install confirmation cancelled unexpectedly',
            );
          }
          for (const srvId of revokeAndCollectUpgradedPluginMcps(
            deps.db,
            beforeMcps,
            installed.name,
            actor,
          )) {
            mcpServerIdsToClose.add(srvId);
          }
          pluginName = installed.name;
          appliedDetail = installed;
        } else if (params.operation === 'register_mcp') {
          if (!params.direct_mcp) {
            throw new AiloraError(
              'ERR_VALIDATION',
              'Direct MCP registration card is missing its validated proposal payload',
            );
          }
          const mcpStore = new McpServerStore(deps.db, deps.workspaceDataDir);
          const created = mcpStore.registerDirectServerFromProposal(
            params.direct_mcp,
            actor,
            nowIso,
          );
          pluginName = created.plugin_name;
          createdDirectMcpServerId = created.id;
          appliedDetail = created;
        } else if (params.operation === 'set_enabled') {
          if (!params.plugin_name || typeof params.enabled !== 'boolean') {
            throw new AiloraError('ERR_VALIDATION', 'Plugin enable card is missing parameters');
          }
          if (!params.enabled) {
            for (const srv of new McpServerStore(deps.db)
              .listServers()
              .filter((s) => s.plugin_name === params.plugin_name)) {
              mcpServerIdsToClose.add(srv.id);
            }
          }
          appliedDetail = svc.setPluginEnabled(params.plugin_name, params.enabled, actor, nowIso);
        } else if (params.operation === 'component_set_enabled') {
          if (
            !params.plugin_name ||
            !params.component_type ||
            !params.component_key ||
            typeof params.enabled !== 'boolean'
          ) {
            throw new AiloraError('ERR_VALIDATION', 'Component enable card is missing parameters');
          }
          if (!params.enabled && params.component_type === 'mcp') {
            const foundMcp = new McpServerStore(deps.db).findServerRow(
              `${params.plugin_name}:${params.component_key}`,
            );
            if (foundMcp) mcpServerIdsToClose.add(foundMcp.view.id);
          }
          appliedDetail = svc.setComponentEnabled(
            params.plugin_name,
            params.component_type,
            params.component_key,
            params.enabled,
            actor,
            nowIso,
          );
        } else if (params.operation === 'remove') {
          if (!params.plugin_name) {
            throw new AiloraError(
              'ERR_VALIDATION',
              'Plugin remove card is missing its plugin name',
            );
          }
          const affectedMcps = new McpServerStore(deps.db)
            .listServers()
            .filter((s) => s.plugin_name === params.plugin_name);
          const grantStore = new AutonomyGrantStore(deps.db);
          for (const srv of affectedMcps) {
            mcpServerIdsToClose.add(srv.id);
            grantStore.revokeForMcpServer(srv.id, actor, Date.now(), 'plugin_removed');
          }
          svc.removePlugin(params.plugin_name, actor, nowIso, card.id);
          appliedDetail = { removed: true, plugin_name: params.plugin_name };
        }
      } else if (
        (params.operation === 'install' || params.operation === 'install_skill') &&
        params.ticket_id
      ) {
        svc.confirmStagedImport(params.ticket_id, 'cancel', actor, nowIso);
      } else if (params.operation === 'register_mcp') {
        appendAuditLog(deps.db, {
          actor,
          plane: 'capabilities',
          action: 'mcp.server.proposal_cancelled',
          targetRef: params.plugin_name ?? card.id,
          metadata: { card_id: card.id },
          timestamp: nowIso,
        });
      }
    } else {
      const parsed = PluginComponentApprovalCardParamsSchema.safeParse(rawParams);
      if (!parsed.success) {
        throw new AiloraError('ERR_VALIDATION', 'Invalid plugin component approval card payload');
      }
      const params = parsed.data;
      operation = params.operation;
      pluginName = params.plugin_name;
      if (decision === 'confirm') {
        if (params.approval_action === 'approve') {
          const currentPlugin = svc.getPlugin(params.plugin_name);
          const currentComponent = currentPlugin?.components.find(
            (item) =>
              item.component_type === params.component_type &&
              item.component_key === params.component_key,
          );
          if (
            !currentComponent ||
            currentComponent.digest !== params.digest ||
            (params.plugin_version !== undefined &&
              currentPlugin?.version !== params.plugin_version)
          ) {
            throw new AiloraError(
              'ERR_CONFLICT',
              'Plugin component changed since this approval card was created; request a new approval.',
            );
          }
          appliedDetail = svc.approveComponent(
            params.plugin_name,
            params.component_type,
            params.component_key,
            actor,
            card.id,
            nowIso,
          );
        } else {
          if (params.component_type === 'mcp') {
            const foundMcp = new McpServerStore(deps.db).findServerRow(
              `${params.plugin_name}:${params.component_key}`,
            );
            if (foundMcp) {
              mcpServerIdsToClose.add(foundMcp.view.id);
              new AutonomyGrantStore(deps.db).revokeForMcpServer(
                foundMcp.view.id,
                actor,
                Date.now(),
                'plugin_component_revoked',
              );
            }
          }
          appliedDetail = svc.revokeComponent(
            params.plugin_name,
            params.component_type,
            params.component_key,
            actor,
            nowIso,
          );
        }
      }
    }

    const nextStatus = decision === 'confirm' ? 'answered' : 'dismissed';
    const cardUpdate = deps.db
      .prepare(
        `UPDATE interaction_cards
         SET status = ?, answers_json = ?, resolved_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(nextStatus, JSON.stringify({ decision }), nowIso, nowIso, card.id);
    if (cardUpdate.changes !== 1) {
      throw new AiloraError('ERR_CONFLICT', 'This plugin card was already decided');
    }
    const msgRow = deps.db
      .prepare("SELECT content_json FROM messages WHERE id = ? AND role = 'card'")
      .get(card.message_id) as { content_json: string } | undefined;
    if (msgRow) {
      try {
        const parsed = JSON.parse(msgRow.content_json) as Record<string, unknown>;
        deps.db.prepare('UPDATE messages SET content_json = ? WHERE id = ?').run(
          JSON.stringify({
            ...parsed,
            status: nextStatus,
            decision,
            decided_at: nowIso,
            ...(pluginName ? { plugin_name: pluginName } : {}),
          }),
          card.message_id,
        );
      } catch {
        // Leave malformed legacy card payloads untouched.
      }
    }
    appendEventLog(deps.db, {
      eventType: 'card.updated',
      entityType: 'card',
      entityId: card.id,
      payload: {
        card_id: card.id,
        message_id: card.message_id,
        thread_id: card.thread_id,
        status: nextStatus,
        decision,
        ...(pluginName ? { plugin_name: pluginName } : {}),
      },
      createdAt: nowIso,
    });
  });

  for (const srvId of mcpServerIdsToClose) {
    await deps.mcpClose?.(srvId).catch(() => undefined);
  }

  let connectionTest: PluginSetupCardConnectionTestReport | undefined;
  if (decision === 'confirm' && createdDirectMcpServerId) {
    if (deps.mcpTest) {
      try {
        const tested = await deps.mcpTest(createdDirectMcpServerId);
        connectionTest = {
          tested: true,
          ok: true,
          server_id: tested.server_id,
          state: tested.runtime_status.state,
          latency_ms: tested.latency_ms,
          tool_count: tested.tools.length,
        };
      } catch (err) {
        connectionTest = {
          tested: true,
          ok: false,
          server_id: createdDirectMcpServerId,
          state: 'error',
          error: err instanceof Error ? err.message : 'MCP connection test failed',
        };
      }
    } else {
      connectionTest = {
        tested: false,
        server_id: createdDirectMcpServerId,
      };
    }
  }

  deps.flushEvents?.();
  return {
    ok: true,
    decision,
    card_id: cardId,
    plugin_name: pluginName,
    operation,
    ...(decision === 'confirm' ? { applied: true, result: appliedDetail } : { cancelled: true }),
    ...(connectionTest ? { connection_test: connectionTest } : {}),
  };
}
