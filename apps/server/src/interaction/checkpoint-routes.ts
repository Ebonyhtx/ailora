import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import {
  AiloraError,
  CheckpointDecisionRequestSchema,
  canonicalSpendFingerprint,
  safeJsonParse,
  type CheckpointDecisionRequest,
  type HumanCheckpointRecord,
} from '@ailora/protocol';
import {
  CheckpointStore,
  parsePaymentRequestJson,
  rowToCheckpointRecord,
  type ApprovalGate,
  type HumanCheckpointRow,
} from '../approval/index.js';
import { appendAuditLog, appendEventLog, withImmediateTx } from '../db/index.js';
import {
  enqueueSteer,
  parseRunRecoveryState,
  type RunRow,
  type RunStore,
} from '../orchestrator/index.js';
import type { HonoEnv } from './app.js';
import type { ThreadProgressCoordinator } from './progress.js';

export interface CheckpointRouteDeps {
  readonly db: DatabaseSync;
  readonly runStore: RunStore;
  readonly approvalGate: ApprovalGate;
  readonly progress?: ThreadProgressCoordinator | undefined;
  readonly onRunResumed?: (() => void) | undefined;
  readonly onRunCancelled?: ((runId: string, reason?: string) => void) | undefined;
  readonly wsHub: { flushPendingEvents(): void };
}

export interface DecideCheckpointResult {
  readonly checkpoint: HumanCheckpointRecord;
  readonly run: RunRow;
}

async function parseJsonBody<S>(
  c: { req: { text(): Promise<string> } },
  schema: {
    safeParse(
      input: unknown,
    ): { success: true; data: S } | { success: false; error: { issues: unknown } };
  },
): Promise<S> {
  const raw = await c.req.text();
  const parsed = safeJsonParse<unknown>(raw || '{}');
  const validated = schema.safeParse(parsed);
  if (!validated.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid request payload', {
      details: { issues: validated.error.issues },
    });
  }
  return validated.data;
}

function isRunWaitingForCheckpoint(
  deps: CheckpointRouteDeps,
  run: RunRow,
  checkpointId: string,
): boolean {
  if (run.status === 'awaiting_user') return true;
  if (run.status !== 'interrupted') return false;
  const recovery = parseRunRecoveryState(run.recovery_state_json);
  if (recovery.previous_status === 'awaiting_user') return true;
  const latest = deps.runStore.getLatestCheckpoint<Record<string, unknown>>(run.id);
  const state = latest?.state;
  return Boolean(
    state &&
    typeof state === 'object' &&
    state['awaiting'] === 'checkpoint' &&
    state['checkpoint_id'] === checkpointId,
  );
}

/**
 * Resolves any open attention_queue rows linked to decided/cancelled human checkpoints inside
 * the decision transaction so no dangling unread reminder remains once the checkpoint is handled.
 */
function resolveCheckpointAttentionInTx(
  db: DatabaseSync,
  input: {
    readonly checkpoints: ReadonlyArray<{
      readonly id: string;
      readonly card_message_id: string | null;
      readonly linked_approval_id: string | null;
    }>;
    readonly runId: string;
    readonly linkedApprovalIds?: readonly string[] | undefined;
  },
  nowIso: string,
  reason: string,
): number {
  const clauses: string[] = [];
  const params: string[] = [];
  const seenAttentionIds = new Set<string>();
  const seenApprovalIds = new Set<string>(
    (input.linkedApprovalIds ?? []).filter((id) => id.length > 0),
  );

  for (const cp of input.checkpoints) {
    clauses.push('ref_id = ?', 'dedupe_key = ?');
    params.push(cp.id, `heartbeat:checkpoint:${cp.id}`);
    if (cp.linked_approval_id) {
      seenApprovalIds.add(cp.linked_approval_id);
    }
    if (cp.card_message_id) {
      clauses.push('ref_id = ?');
      params.push(cp.card_message_id);
      const cardMsg = db
        .prepare('SELECT content_json FROM messages WHERE id = ?')
        .get(cp.card_message_id) as { content_json: string } | undefined;
      if (cardMsg?.content_json) {
        try {
          const parsed = JSON.parse(cardMsg.content_json) as Record<string, unknown>;
          if (
            typeof parsed['attention_id'] === 'string' &&
            parsed['attention_id'].length > 0 &&
            !seenAttentionIds.has(parsed['attention_id'])
          ) {
            seenAttentionIds.add(parsed['attention_id']);
            clauses.push('id = ?');
            params.push(parsed['attention_id']);
          }
        } catch {
          // Ignore malformed card JSON.
        }
      }
    }
  }

  for (const approvalId of seenApprovalIds) {
    clauses.push('ref_id = ?', 'dedupe_key = ?');
    params.push(approvalId, `heartbeat:approval:${approvalId}`);
  }

  const otherPendingCheckpoint = db
    .prepare(
      `SELECT 1 AS hit FROM human_checkpoints WHERE run_id = ? AND status = 'pending' LIMIT 1`,
    )
    .get(input.runId) as { hit: number } | undefined;
  if (!otherPendingCheckpoint) {
    clauses.push('dedupe_key = ?');
    params.push(`heartbeat:awaiting_run:${input.runId}`);

    const otherPendingApproval = db
      .prepare(`SELECT 1 AS hit FROM approvals WHERE run_id = ? AND status = 'pending' LIMIT 1`)
      .get(input.runId) as { hit: number } | undefined;
    if (!otherPendingApproval) {
      clauses.push("(kind = 'approval' AND ref_id = ?)");
      params.push(input.runId);
    }
  }

  if (clauses.length === 0) return 0;
  const res = db
    .prepare(
      `UPDATE attention_queue
       SET resolved_at = ?, suppressed_reason = COALESCE(suppressed_reason, ?)
       WHERE resolved_at IS NULL AND (${clauses.join(' OR ')})`,
    )
    .run(nowIso, reason, ...params);
  const changed = Number(res.changes);
  if (changed > 0) {
    appendEventLog(db, {
      eventType: 'capsule.updated',
      entityType: 'attention',
      entityId: input.checkpoints[0]?.id ?? input.runId,
      payload: {
        resolved: changed,
        reason,
        checkpoint_id: input.checkpoints[0]?.id ?? null,
        run_id: input.runId,
      },
      createdAt: nowIso,
    });
  }
  return changed;
}

/**
 * Out-of-band human checkpoint decision (ADR-0050 §4.2): one authenticated transaction updates
 * the checkpoint row/card, performs the D12 merged payment binding when present, transitions
 * the run (resume or cancel), and emits audit/event records. Never parses chat or tool output.
 */
export function decideHumanCheckpoint(
  deps: CheckpointRouteDeps,
  input: {
    readonly checkpointId: string;
    readonly decision: CheckpointDecisionRequest;
    readonly actorDeviceId: string;
    readonly nowMs?: number | undefined;
  },
): DecideCheckpointResult {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const checkpointStore = new CheckpointStore(deps.db);
  const outcome = withImmediateTx(deps.db, () => {
    const checkpoint = checkpointStore.getRowById(input.checkpointId);
    if (!checkpoint) {
      throw new AiloraError('ERR_NOT_FOUND', `Checkpoint "${input.checkpointId}" not found`);
    }
    if (checkpoint.status !== 'pending') {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Checkpoint "${checkpoint.id}" is already ${checkpoint.status}`,
      );
    }
    const run = deps.runStore.requireRun(checkpoint.run_id);
    if (!isRunWaitingForCheckpoint(deps, run, checkpoint.id)) {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Run "${run.id}" is ${run.status} and is not waiting for this checkpoint`,
      );
    }
    const comment =
      typeof input.decision.comment === 'string' && input.decision.comment.trim()
        ? input.decision.comment.trim().slice(0, 4000)
        : null;
    const decision = input.decision.decision;

    let linkedApprovalId: string | null = null;
    if (decision === 'approved') {
      const paymentRequest = parsePaymentRequestJson(checkpoint.payment_request_json);
      const checkpointRecord = checkpointStore.getById(checkpoint.id);
      const spend = checkpointRecord?.spend;
      if (paymentRequest) {
        if (
          paymentRequest.risk_tier !== 'high' ||
          (paymentRequest.allowed_scopes !== undefined &&
            !paymentRequest.allowed_scopes.includes('once'))
        ) {
          throw new AiloraError(
            'ERR_APPROVAL_HIGH_RISK_SCOPE',
            'Merged payment approvals must be high-risk once-only confirmations',
          );
        }
        const fingerprint =
          checkpoint.spend_fingerprint ?? (spend ? canonicalSpendFingerprint(spend) : null);
        if (!fingerprint) {
          throw new AiloraError(
            'ERR_TX_INVARIANT',
            'Merged spend checkpoint is missing its server spend fingerprint',
          );
        }
        const pendingApproval = deps.approvalGate.createPendingApproval({
          runId: run.id,
          cardMessageId: checkpoint.card_message_id,
          connector: paymentRequest.connector,
          destination: paymentRequest.destination,
          useCase: paymentRequest.use_case,
          impactSummary: paymentRequest.impact_summary,
          scriptPreview: paymentRequest.script_preview ?? null,
          riskTier: 'high',
          scope: 'once',
          checkpointId: checkpoint.id,
          spendFingerprint: fingerprint,
          nowMs,
        });
        deps.approvalGate.decideApproval(
          pendingApproval.id,
          {
            decision: 'approve',
            scope: 'once',
            decided_by_device_id: input.actorDeviceId,
          },
          { nowMs },
        );
        linkedApprovalId = pendingApproval.id;
      }
    }

    const updatedRow = checkpointStore.applyDecision({
      checkpoint,
      status: decision,
      decisionComment: comment,
      decidedByDeviceId: input.actorDeviceId,
      nowMs,
      linkedApprovalId,
    });

    appendAuditLog(deps.db, {
      actor: input.actorDeviceId,
      plane: 'approval',
      action: `checkpoint.${decision}`,
      targetRef: checkpoint.id,
      metadata: {
        run_id: run.id,
        kind: checkpoint.kind,
        checkpoint_key: checkpoint.checkpoint_key,
        has_comment: Boolean(comment),
        ...(linkedApprovalId ? { linked_approval_id: linkedApprovalId } : {}),
      },
      timestamp: nowIso,
    });

    const resolvedCheckpoints: Array<{
      readonly id: string;
      readonly card_message_id: string | null;
      readonly linked_approval_id: string | null;
    }> = [
      {
        id: updatedRow.id,
        card_message_id: updatedRow.card_message_id,
        linked_approval_id: updatedRow.linked_approval_id,
      },
    ];

    let updatedRun: RunRow;
    if (decision === 'rejected') {
      updatedRun = deps.runStore.transitionRun(run.id, 'cancelled', {
        reason: 'checkpoint_rejected',
        acceptanceStatus: 'not_applicable',
        nowIso,
      });
      const siblingPending = deps.db
        .prepare(
          `SELECT id, card_message_id, linked_approval_id FROM human_checkpoints
           WHERE run_id = ? AND status = 'pending'`,
        )
        .all(run.id) as Array<{
        id: string;
        card_message_id: string | null;
        linked_approval_id: string | null;
      }>;
      resolvedCheckpoints.push(...siblingPending);
      checkpointStore.cancelPendingForRun(run.id, { reason: 'checkpoint_rejected', nowMs });
      appendEventLog(deps.db, {
        eventType: 'checkpoint.rejected',
        entityType: 'checkpoint',
        entityId: checkpoint.id,
        payload: {
          checkpoint_id: checkpoint.id,
          run_id: run.id,
          status: 'rejected',
        },
        createdAt: nowIso,
      });
    } else {
      const wasInterrupted = run.status === 'interrupted';
      const recoveryState = wasInterrupted
        ? { ...parseRunRecoveryState(run.recovery_state_json), resumed_at: nowIso }
        : undefined;
      updatedRun = deps.runStore.transitionRun(run.id, 'running', {
        reason: decision === 'approved' ? 'checkpoint_approved' : 'checkpoint_changes_requested',
        leaseOwner: 'resume_pending',
        leaseExpiresAt: new Date(nowMs + 120_000).toISOString(),
        nextStep: 'resume_worker',
        checkpointState: {
          checkpoint_decision: {
            checkpoint_id: checkpoint.id,
            decision,
            title: checkpoint.title,
            kind: checkpoint.kind,
            ...(comment ? { comment } : {}),
            ...(linkedApprovalId ? { linked_approval_id: linkedApprovalId } : {}),
          },
        },
        ...(recoveryState ? { recoveryState: { ...recoveryState } } : {}),
        nowIso,
      });
      if (decision === 'changes_requested') {
        const instruction = `用户对检查点「${checkpoint.title}」提出了修改意见：${
          comment || '请按更高质量调整'
        }`.slice(0, 2000);
        enqueueSteer(deps.db, {
          runId: run.id,
          threadId: run.thread_id,
          instruction,
          via: 'checkpoint_changes_requested',
          checkpointId: checkpoint.id,
          nowIso,
        });
        try {
          deps.db
            .prepare(
              `INSERT INTO agent_messages (
                 id, thread_id, run_id, from_role, from_agent_id, to_role, to_agent_id,
                 kind, content, deliverables_json, metadata_json, created_at, delivered_at
               ) VALUES (?, ?, ?, 'main', 'main', 'subagent', ?, 'instruction', ?, '[]', ?, ?, NULL)`,
            )
            .run(
              `amsg_${randomUUID()}`,
              run.thread_id,
              run.id,
              run.id,
              instruction,
              JSON.stringify({
                via: 'checkpoint_changes_requested',
                checkpoint_id: checkpoint.id,
              }),
              nowIso,
            );
        } catch {
          // Legacy DB fixtures without migration 0010 still rely on enqueueSteer above.
        }
      }
      appendEventLog(deps.db, {
        eventType: 'checkpoint.decided',
        entityType: 'checkpoint',
        entityId: checkpoint.id,
        payload: {
          checkpoint_id: checkpoint.id,
          run_id: run.id,
          status: decision,
          ...(linkedApprovalId ? { linked_approval_id: linkedApprovalId } : {}),
        },
        createdAt: nowIso,
      });
    }

    resolveCheckpointAttentionInTx(
      deps.db,
      {
        checkpoints: resolvedCheckpoints,
        runId: run.id,
        ...(linkedApprovalId ? { linkedApprovalIds: [linkedApprovalId] } : {}),
      },
      nowIso,
      decision,
    );

    const checkpointRecord = checkpointStore.getById(updatedRow.id);
    if (!checkpointRecord) {
      throw new AiloraError('ERR_TX_INVARIANT', 'Failed to reload checkpoint after decision');
    }
    return { checkpoint: checkpointRecord, run: updatedRun };
  });

  const isRoot = !outcome.run.parent_run_id;
  if (input.decision.decision === 'rejected') {
    deps.onRunCancelled?.(outcome.run.id, 'checkpoint_rejected');
    deps.progress?.note({
      threadId: outcome.run.thread_id,
      runId: outcome.run.id,
      state: 'idle',
      reason: 'checkpoint_rejected',
      terminal: true,
      isRoot,
    });
  } else {
    deps.progress?.note({
      threadId: outcome.run.thread_id,
      runId: outcome.run.id,
      state: 'working',
      reason:
        input.decision.decision === 'approved'
          ? 'checkpoint_approved'
          : 'checkpoint_changes_requested',
      isRoot,
    });
    deps.onRunResumed?.();
  }
  deps.wsHub.flushPendingEvents();
  return outcome;
}

export function registerCheckpointRoutes(app: Hono<HonoEnv>, deps: CheckpointRouteDeps): void {
  app.post('/api/checkpoints/:id/decide', async (c) => {
    const checkpointId = c.req.param('id');
    const body = await parseJsonBody(c, CheckpointDecisionRequestSchema);
    const session = c.get('session');
    const result = decideHumanCheckpoint(deps, {
      checkpointId,
      decision: body,
      actorDeviceId: session?.deviceId ?? 'user',
    });
    return c.json({ ok: true, checkpoint: result.checkpoint, run: result.run });
  });

  app.get('/api/checkpoints', (c) => {
    const threadId = c.req.query('thread_id');
    const runId = c.req.query('run_id');
    const store = new CheckpointStore(deps.db);
    let items: HumanCheckpointRecord[];
    if (runId) {
      items = store.listByRun(runId);
      if (threadId) items = items.filter((item) => item.thread_id === threadId);
    } else if (threadId) {
      items = store.listByThread(threadId);
    } else {
      const rows = deps.db
        .prepare('SELECT * FROM human_checkpoints ORDER BY created_at DESC, rowid DESC LIMIT 200')
        .all() as unknown as HumanCheckpointRow[];
      items = rows.map(rowToCheckpointRecord);
    }
    return c.json({ items });
  });
}
