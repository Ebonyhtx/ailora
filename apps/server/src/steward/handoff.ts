import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { SubagentHandoffSchema, type SubagentHandoff } from '@ailora/protocol';
import { appendEventLog, withImmediateTx } from '../db/index.js';
import { projectModelText } from '../llm/index.js';
import type { AttentionGate, AttentionQueueRow } from './attention-gate.js';

export type HandoffDecision = 'pending' | 'send' | 'skip' | 'nothing_to_do';
export type HandoffDeliveryStatus =
  'pending' | 'delivered' | 'digest' | 'archive' | 'suppressed' | 'expired';

export interface HandoffEnvelope {
  readonly id: string;
  readonly run_id: string;
  readonly parent_run_id: string | null;
  readonly thread_id: string;
  readonly goal: string;
  readonly status: string;
  readonly summary_md: string;
  readonly content_hash: string;
  readonly artifacts_json: string;
  readonly evidence_json: string;
  readonly acceptance: 'passed' | 'failed' | 'unknown';
  readonly freshness_json: string;
  readonly suggested_delivery: 'inline' | 'digest' | 'archive' | 'silent';
  readonly decision: HandoffDecision;
  readonly delivery_status: HandoffDeliveryStatus;
  readonly decided_at: string | null;
  readonly delivered_at: string | null;
  readonly structured_json?: string | undefined;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface CreateHandoffInput {
  readonly runId: string;
  readonly parentRunId?: string | null | undefined;
  readonly threadId: string;
  readonly goal: string;
  readonly status: string;
  readonly summaryMd: string;
  readonly acceptance?: 'passed' | 'failed' | 'unknown' | undefined;
  readonly artifacts?: readonly Record<string, unknown>[] | undefined;
  readonly evidence?: readonly Record<string, unknown>[] | undefined;
  readonly suggestedDelivery?: 'inline' | 'digest' | 'archive' | 'silent' | undefined;
  readonly validForMs?: number | undefined;
  readonly sources?: readonly string[] | undefined;
  readonly nowIso?: string | undefined;
  readonly handoffId?: string | undefined;
  readonly structuredJson?: string | undefined;
}

export interface UpdateHandoffPresentationInput {
  readonly runId: string;
  readonly handoffId?: string | undefined;
  readonly parentRunId?: string | null | undefined;
  readonly threadId: string;
  readonly goal: string;
  readonly status: string;
  readonly summaryMd: string;
  readonly acceptance: 'passed' | 'failed' | 'unknown';
  readonly structuredHandoff?: SubagentHandoff | undefined;
  readonly suggestedDelivery?: 'inline' | 'digest' | 'archive' | 'silent' | undefined;
  readonly validForMs?: number | undefined;
  readonly nowIso?: string | undefined;
}

export interface HandoffDecisionResult {
  readonly envelope: HandoffEnvelope;
  readonly deliverToChat: boolean;
  readonly decision: HandoffDecision;
  readonly deliveryStatus: HandoffDeliveryStatus;
  readonly attention?: AttentionQueueRow | undefined;
  readonly reason: string;
}

function normalizeSummary(summary: string): string {
  return summary.replace(/\s+/g, ' ').trim();
}

function hashSummary(summary: string): string {
  return createHash('sha256').update(normalizeSummary(summary), 'utf8').digest('hex');
}

/**
 * Durable Handoff envelopes (ADR-0022): a completed Task/Worker never writes directly to the
 * user stream. It persists a concise brief for the main Agent; the main Agent re-checks
 * freshness/novelty and the Attention Gate applies delivery policy.
 */
export class HandoffStore {
  constructor(private readonly db: DatabaseSync) {}

  createForRun(input: CreateHandoffInput): {
    readonly envelope: HandoffEnvelope;
    readonly created: boolean;
  } {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const validForMs = input.validForMs ?? 24 * 60 * 60 * 1000;
    const validUntil = new Date((Date.parse(nowIso) || Date.now()) + validForMs).toISOString();
    const canonicalSummaryMd = projectModelText(input.summaryMd);
    const contentHash = hashSummary(canonicalSummaryMd);
    const existing = this.db
      .prepare('SELECT * FROM run_handoffs WHERE run_id = ?')
      .get(input.runId) as HandoffEnvelope | undefined;
    if (existing) return { envelope: existing, created: false };

    const id = input.handoffId ?? `hnd_${randomUUID()}`;
    const acceptance = input.acceptance ?? 'unknown';
    const suggested =
      input.suggestedDelivery ??
      (input.status === 'completed'
        ? acceptance === 'failed'
          ? 'digest'
          : 'inline'
        : input.status === 'failed'
          ? 'inline'
          : 'archive');
    const freshness = JSON.stringify({
      produced_at: nowIso,
      valid_until: validUntil,
      sources: input.sources ?? [input.runId],
    });

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO run_handoffs (
             id, run_id, parent_run_id, thread_id, goal, status, summary_md, content_hash,
             artifacts_json, evidence_json, acceptance, freshness_json, suggested_delivery,
             decision, delivery_status, structured_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, ?, ?)`,
        )
        .run(
          id,
          input.runId,
          input.parentRunId ?? null,
          input.threadId,
          input.goal,
          input.status,
          canonicalSummaryMd,
          contentHash,
          JSON.stringify(input.artifacts ?? []),
          JSON.stringify(input.evidence ?? []),
          acceptance,
          freshness,
          suggested,
          input.structuredJson ?? '',
          nowIso,
          nowIso,
        );
      appendEventLog(this.db, {
        eventType: 'handoff.created',
        entityType: 'handoff',
        entityId: id,
        payload: { handoff_id: id, run_id: input.runId, thread_id: input.threadId },
        createdAt: nowIso,
      });
    });

    const created = this.db.prepare('SELECT * FROM run_handoffs WHERE id = ?').get(id) as
      HandoffEnvelope | undefined;
    if (!created) throw new Error('Missing handoff after insert');
    return { envelope: created, created: true };
  }

  getByRun(runId: string): HandoffEnvelope | null {
    const row = this.db.prepare('SELECT * FROM run_handoffs WHERE run_id = ?').get(runId) as
      HandoffEnvelope | undefined;
    return row ?? null;
  }

  /** Reads the persisted structured SubagentHandoff (ADR-0041); legacy empty rows return null. */
  getStructuredByRun(runId: string): SubagentHandoff | null {
    const row = this.getByRun(runId);
    if (!row?.structured_json) return null;
    try {
      const parsed = SubagentHandoffSchema.safeParse(JSON.parse(row.structured_json));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /**
   * Updates/creates the handoff envelope for a new-protocol Run with the main Agent's final
   * presentation summary and structured handoff. Decision/delivery fields are preserved when
   * the row already exists so the Attention Gate can decide delivery exactly once.
   */
  updatePresentationForRun(input: UpdateHandoffPresentationInput): HandoffEnvelope {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const validForMs = input.validForMs ?? 24 * 60 * 60 * 1000;
    const canonicalSummaryMd = projectModelText(input.summaryMd);
    const contentHash = hashSummary(canonicalSummaryMd);
    const freshness = JSON.stringify({
      produced_at: nowIso,
      valid_until: new Date((Date.parse(nowIso) || Date.now()) + validForMs).toISOString(),
      sources: [input.runId],
    });
    const existing = this.getByRun(input.runId);
    const structuredJson = input.structuredHandoff
      ? JSON.stringify(input.structuredHandoff)
      : (existing?.structured_json ?? '');
    const suggested =
      input.suggestedDelivery ??
      (input.status === 'completed'
        ? input.acceptance === 'failed'
          ? 'digest'
          : 'inline'
        : input.status === 'failed'
          ? 'inline'
          : 'archive');
    if (existing) {
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            `UPDATE run_handoffs
             SET parent_run_id = COALESCE(?, parent_run_id), goal = ?, status = ?,
                 summary_md = ?, content_hash = ?, artifacts_json = ?, evidence_json = ?,
                 acceptance = ?, freshness_json = ?, suggested_delivery = ?,
                 structured_json = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.parentRunId ?? null,
            input.goal,
            input.status,
            canonicalSummaryMd,
            contentHash,
            JSON.stringify(input.structuredHandoff?.artifacts ?? []),
            JSON.stringify(input.structuredHandoff?.acceptance_evidence ?? []),
            input.acceptance,
            freshness,
            suggested,
            structuredJson,
            nowIso,
            existing.id,
          );
      });
      const updated = this.getById(existing.id);
      if (!updated) throw new Error('Missing handoff after presentation update');
      return updated;
    }
    const id = input.handoffId ?? `hnd_${randomUUID()}`;
    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO run_handoffs (
             id, run_id, parent_run_id, thread_id, goal, status, summary_md, content_hash,
             artifacts_json, evidence_json, acceptance, freshness_json, suggested_delivery,
             decision, delivery_status, structured_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, ?, ?)`,
        )
        .run(
          id,
          input.runId,
          input.parentRunId ?? null,
          input.threadId,
          input.goal,
          input.status,
          canonicalSummaryMd,
          contentHash,
          JSON.stringify(input.structuredHandoff?.artifacts ?? []),
          JSON.stringify(input.structuredHandoff?.acceptance_evidence ?? []),
          input.acceptance,
          freshness,
          suggested,
          structuredJson,
          nowIso,
          nowIso,
        );
      appendEventLog(this.db, {
        eventType: 'handoff.created',
        entityType: 'handoff',
        entityId: id,
        payload: {
          handoff_id: id,
          run_id: input.runId,
          thread_id: input.threadId,
          structured: Boolean(input.structuredHandoff),
        },
        createdAt: nowIso,
      });
    });
    const created = this.getById(id);
    if (!created) throw new Error('Missing handoff after presentation insert');
    return created;
  }

  getById(id: string): HandoffEnvelope | null {
    const row = this.db.prepare('SELECT * FROM run_handoffs WHERE id = ?').get(id) as
      HandoffEnvelope | undefined;
    return row ?? null;
  }

  listForThread(threadId: string, limit = 50): readonly HandoffEnvelope[] {
    return this.db
      .prepare(
        'SELECT * FROM run_handoffs WHERE thread_id = ? AND parent_run_id IS NULL ORDER BY created_at DESC LIMIT ?',
      )
      .all(threadId, limit) as unknown as HandoffEnvelope[];
  }

  private updateDecision(
    id: string,
    decision: HandoffDecision,
    deliveryStatus: HandoffDeliveryStatus,
    nowIso: string,
    markDelivered: boolean,
  ): HandoffEnvelope {
    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE run_handoffs
           SET decision = ?, delivery_status = ?, decided_at = COALESCE(decided_at, ?),
               delivered_at = CASE WHEN ? THEN COALESCE(delivered_at, ?) ELSE delivered_at END,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(decision, deliveryStatus, nowIso, markDelivered ? 1 : 0, nowIso, nowIso, id);
    });
    const updated = this.getById(id);
    if (!updated) throw new Error('Missing handoff after decision');
    return updated;
  }

  markDelivered(handoffId: string, nowIso = new Date().toISOString()): HandoffEnvelope {
    return this.updateDecision(handoffId, 'send', 'delivered', nowIso, true);
  }

  /** Main-agent preference gate decided this proactive result is not worth surfacing now. */
  suppressByPreference(handoffId: string, nowIso = new Date().toISOString()): HandoffEnvelope {
    return this.updateDecision(handoffId, 'skip', 'suppressed', nowIso, false);
  }

  /**
   * Main-Agent novelty/decision + Attention Gate policy. Explicitly delegated interactive
   * tasks deliver once; proactive/routine results only reach chat when the Gate allows a
   * capsule. Duplicate/non-fresh outcomes are archived with `nothing_to_do`.
   */
  decideDelivery(
    handoff: HandoffEnvelope,
    options: {
      readonly isRoutine: boolean;
      readonly userRequested?: boolean | undefined;
      readonly gate?: AttentionGate | undefined;
      readonly nowIso?: string | undefined;
    },
  ): HandoffDecisionResult {
    const nowIso = options.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();

    if (handoff.decision !== 'pending' || handoff.delivery_status !== 'pending') {
      return {
        envelope: handoff,
        deliverToChat: false,
        decision: handoff.decision,
        deliveryStatus: handoff.delivery_status,
        reason: 'already_decided',
      };
    }

    let freshness: { valid_until?: string } = {};
    try {
      freshness = JSON.parse(handoff.freshness_json) as { valid_until?: string };
    } catch {
      freshness = {};
    }
    if (freshness.valid_until && (Date.parse(freshness.valid_until) || 0) <= nowMs) {
      const envelope = this.updateDecision(handoff.id, 'skip', 'expired', nowIso, false);
      return {
        envelope,
        deliverToChat: false,
        decision: 'skip',
        deliveryStatus: 'expired',
        reason: 'stale',
      };
    }

    const normalized = normalizeSummary(handoff.summary_md);
    if (!normalized || /^\[NO_REPLY\]/i.test(normalized)) {
      const envelope = this.updateDecision(
        handoff.id,
        'nothing_to_do',
        'suppressed',
        nowIso,
        false,
      );
      return {
        envelope,
        deliverToChat: false,
        decision: 'nothing_to_do',
        deliveryStatus: 'suppressed',
        reason: 'no_reply',
      };
    }

    if (options.isRoutine) {
      const cutoff = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
      const duplicate = this.db
        .prepare(
          `SELECT id FROM run_handoffs
           WHERE thread_id = ? AND id != ? AND content_hash = ?
             AND delivery_status = 'delivered' AND created_at >= ?
           LIMIT 1`,
        )
        .get(handoff.thread_id, handoff.id, handoff.content_hash, cutoff) as
        { id: string } | undefined;
      if (duplicate) {
        const envelope = this.updateDecision(
          handoff.id,
          'nothing_to_do',
          'suppressed',
          nowIso,
          false,
        );
        return {
          envelope,
          deliverToChat: false,
          decision: 'nothing_to_do',
          deliveryStatus: 'suppressed',
          reason: 'duplicate_content',
        };
      }

      if (!options.gate) {
        const envelope = this.updateDecision(handoff.id, 'skip', 'archive', nowIso, false);
        return {
          envelope,
          deliverToChat: false,
          decision: 'skip',
          deliveryStatus: 'archive',
          reason: 'no_attention_gate',
        };
      }

      const failed = handoff.status === 'failed' || handoff.acceptance === 'failed';
      const attention = options.gate.evaluateAndEnqueue({
        kind: 'run_alert',
        refId: handoff.run_id,
        title: handoff.goal,
        urgency: failed ? 0.82 : 0.55,
        actionability: failed ? 0.8 : 0.65,
        userRequested: options.userRequested === true,
        dedupeKey: `handoff:${handoff.run_id}`,
        expiresAt:
          typeof freshness.valid_until === 'string' && freshness.valid_until
            ? freshness.valid_until
            : null,
        nowIso,
      });
      if (attention.surface_target === 'capsule') {
        const envelope = this.updateDecision(handoff.id, 'send', 'pending', nowIso, false);
        return {
          envelope,
          deliverToChat: true,
          decision: 'send',
          deliveryStatus: 'pending',
          attention,
          reason: 'capsule',
        };
      }
      const deliveryStatus: HandoffDeliveryStatus =
        attention.surface_target === 'digest' ? 'digest' : 'archive';
      const envelope = this.updateDecision(handoff.id, 'skip', deliveryStatus, nowIso, false);
      return {
        envelope,
        deliverToChat: false,
        decision: 'skip',
        deliveryStatus,
        attention,
        reason: attention.suppressed_reason ?? attention.surface_target,
      };
    }

    const envelope = this.updateDecision(handoff.id, 'send', 'pending', nowIso, false);
    return {
      envelope,
      deliverToChat: true,
      decision: 'send',
      deliveryStatus: 'pending',
      reason: 'interactive_task',
    };
  }
}
