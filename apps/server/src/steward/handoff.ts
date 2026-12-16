import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  SubagentHandoffSchema,
  type HandoffArtifact,
  type SubagentHandoff,
} from '@ailora/protocol';
import { appendEventLog, withImmediateTx } from '../db/index.js';
import { projectModelText } from '../llm/index.js';
import type { AttentionGate, AttentionQueueRow } from './attention-gate.js';
import {
  listLegacyHandoffsForThread,
  readLegacyHandoffById,
  readLegacyHandoffByRun,
} from './legacy-handoff-adapter.js';

export type HandoffDecision = 'pending' | 'send' | 'skip' | 'nothing_to_do';
export type HandoffDeliveryStatus =
  'pending' | 'delivered' | 'digest' | 'archive' | 'suppressed' | 'expired';

export interface HandoffEnvelope {
  readonly id: string;
  readonly run_id: string;
  readonly parent_run_id: string | null;
  readonly thread_id: string;
  readonly title: string;
  readonly status: string;
  readonly presentation_text: string;
  readonly content_hash: string;
  readonly acceptance: 'passed' | 'failed' | 'unknown';
  readonly freshness_json: string;
  readonly suggested_delivery: 'inline' | 'digest' | 'archive' | 'silent';
  readonly decision: HandoffDecision;
  readonly delivery_status: HandoffDeliveryStatus;
  readonly decided_at: string | null;
  readonly delivered_at: string | null;
  /** Canonical structured handoff; null only for read-only legacy release-N rows. */
  readonly structured: SubagentHandoff | null;
  readonly legacy: boolean;
  readonly created_at: string;
  readonly updated_at: string;
}

interface SubagentHandoffRow {
  readonly handoff_id: string;
  readonly run_id: string;
  readonly parent_run_id: string | null;
  readonly thread_id: string;
  readonly structured_json: string;
  readonly presentation_title: string;
  readonly presentation_text: string;
  readonly content_hash: string;
  readonly envelope_status: string;
  readonly acceptance: 'passed' | 'failed' | 'unknown';
  readonly freshness_json: string;
  readonly suggested_delivery: 'inline' | 'digest' | 'archive' | 'silent';
  readonly decision: HandoffDecision;
  readonly delivery_status: HandoffDeliveryStatus;
  readonly decided_at: string | null;
  readonly delivered_at: string | null;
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
  readonly structuredHandoff?: SubagentHandoff | undefined;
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

function parseStructuredJson(raw: string): SubagentHandoff | null {
  if (!raw) return null;
  try {
    const parsed = SubagentHandoffSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function rowToEnvelope(row: SubagentHandoffRow): HandoffEnvelope {
  return {
    id: row.handoff_id,
    run_id: row.run_id,
    parent_run_id: row.parent_run_id,
    thread_id: row.thread_id,
    title: row.presentation_title,
    status: row.envelope_status,
    presentation_text: row.presentation_text,
    content_hash: row.content_hash,
    acceptance: row.acceptance,
    freshness_json: row.freshness_json,
    suggested_delivery: row.suggested_delivery,
    decision: row.decision,
    delivery_status: row.delivery_status,
    decided_at: row.decided_at,
    delivered_at: row.delivered_at,
    structured: parseStructuredJson(row.structured_json),
    legacy: false,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function structuredStatusForEnvelope(status: string): SubagentHandoff['status'] {
  if (status === 'failed') return 'failed';
  if (status === 'blocked_needs_user') return 'blocked_needs_user';
  if (status === 'partial') return 'partial';
  return 'completed';
}

function mapArtifacts(raw: readonly Record<string, unknown>[] | undefined): HandoffArtifact[] {
  if (!raw) return [];
  const out: HandoffArtifact[] = [];
  for (const item of raw.slice(0, 64)) {
    const title = typeof item['title'] === 'string' ? item['title'].trim() : '';
    if (!title) continue;
    const artifact: HandoffArtifact = {
      artifact_id:
        typeof item['artifact_id'] === 'string' && item['artifact_id'].trim()
          ? item['artifact_id'].trim().slice(0, 120)
          : `artifact_${out.length + 1}`,
      title: title.slice(0, 240),
      kind:
        typeof item['kind'] === 'string' && item['kind'].trim()
          ? item['kind'].trim().slice(0, 80)
          : typeof item['artifact_kind'] === 'string' && item['artifact_kind'].trim()
            ? item['artifact_kind'].trim().slice(0, 80)
            : 'file',
    };
    if (typeof item['library_item_id'] === 'string' && item['library_item_id']) {
      out.push({ ...artifact, library_item_id: item['library_item_id'].slice(0, 120) });
    } else if (typeof item['board_id'] === 'string' && item['board_id']) {
      out.push({ ...artifact, board_id: item['board_id'].slice(0, 120) });
    } else if (typeof item['path_ref'] === 'string' && item['path_ref']) {
      out.push({ ...artifact, path_ref: item['path_ref'].slice(0, 500) });
    } else {
      out.push(artifact);
    }
  }
  return out;
}

function buildMinimalStructuredHandoff(input: {
  readonly handoffId: string;
  readonly runId: string;
  readonly parentRunId?: string | null | undefined;
  readonly goal: string;
  readonly status: string;
  readonly acceptance: 'passed' | 'failed' | 'unknown';
  readonly artifacts?: readonly Record<string, unknown>[] | undefined;
}): SubagentHandoff {
  const artifacts = mapArtifacts(input.artifacts);
  const status = structuredStatusForEnvelope(input.status);
  const title = (input.goal || input.runId).trim().slice(0, 240) || input.runId;
  const handoff: SubagentHandoff = {
    handoff_id: input.handoffId,
    run_id: input.runId,
    ...(input.parentRunId ? { parent_run_id: input.parentRunId } : {}),
    role: 'worker',
    status,
    brief: {
      goal: (input.goal || input.runId).trim().slice(0, 4000) || input.runId,
      constraints: [],
      expected_deliverables: [],
      acceptance_criteria: [],
      workspace_ref: `tasks/${input.runId}`,
      verification_route: 'none',
      trigger_reasons: [],
    },
    artifacts,
    acceptance_evidence: [],
    ...(status === 'failed' || status === 'partial'
      ? {
          failure: {
            failure_class: 'worker_failed' as const,
            user_safe_summary_key: 'delivery_failed' as const,
            retryable: false,
          },
        }
      : {}),
    unresolved: [],
    retry: { attempt: 0, max_attempts: 0, cost_usd: 0, idempotency_keys: [] },
    resume_state: {
      completed_steps: [],
      artifacts_so_far: artifacts.map((artifact) => artifact.title).slice(0, 64),
    },
    presentation_context: {
      title,
      deliverable_titles: artifacts.map((artifact) => artifact.title),
      has_deliverables: artifacts.length > 0,
      is_interactive_app: false,
      user_safe_notes: [],
    },
  };
  return SubagentHandoffSchema.parse(handoff);
}

function resolveStructuredHandoff(input: {
  readonly handoffId: string;
  readonly runId: string;
  readonly parentRunId?: string | null | undefined;
  readonly goal: string;
  readonly status: string;
  readonly summaryMd: string;
  readonly acceptance: 'passed' | 'failed' | 'unknown';
  readonly artifacts?: readonly Record<string, unknown>[] | undefined;
  readonly structuredHandoff?: SubagentHandoff | undefined;
  readonly structuredJson?: string | undefined;
}): SubagentHandoff {
  if (input.structuredHandoff) return input.structuredHandoff;
  const parsed = input.structuredJson ? parseStructuredJson(input.structuredJson) : null;
  if (parsed) return parsed;
  return buildMinimalStructuredHandoff({
    handoffId: input.handoffId,
    runId: input.runId,
    ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
    goal: input.goal,
    status: input.status,
    acceptance: input.acceptance,
    ...(input.artifacts ? { artifacts: input.artifacts } : {}),
  });
}

function suggestedFor(
  status: string,
  acceptance: 'passed' | 'failed' | 'unknown',
): 'inline' | 'digest' | 'archive' | 'silent' {
  return status === 'completed'
    ? acceptance === 'failed'
      ? 'digest'
      : 'inline'
    : status === 'failed'
      ? 'inline'
      : 'archive';
}

/**
 * Durable Handoff envelopes (ADR-0022/ADR-0043): a completed Task/Worker never writes directly
 * to the user stream. New-protocol handoffs live only in `subagent_handoffs`; old `run_handoffs`
 * rows are read through the release-N read-only adapter and are never written again.
 */
export class HandoffStore {
  constructor(private readonly db: DatabaseSync) {}

  private canonicalByRun(runId: string): HandoffEnvelope | null {
    const row = this.db.prepare('SELECT * FROM subagent_handoffs WHERE run_id = ?').get(runId) as
      SubagentHandoffRow | undefined;
    return row ? rowToEnvelope(row) : null;
  }

  private canonicalById(id: string): HandoffEnvelope | null {
    const row = this.db.prepare('SELECT * FROM subagent_handoffs WHERE handoff_id = ?').get(id) as
      SubagentHandoffRow | undefined;
    return row ? rowToEnvelope(row) : null;
  }

  createForRun(input: CreateHandoffInput): {
    readonly envelope: HandoffEnvelope;
    readonly created: boolean;
  } {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const validForMs = input.validForMs ?? 24 * 60 * 60 * 1000;
    const validUntil = new Date((Date.parse(nowIso) || Date.now()) + validForMs).toISOString();
    const canonicalSummaryMd = projectModelText(input.summaryMd);
    const contentHash = hashSummary(canonicalSummaryMd);
    const existing = this.getByRun(input.runId);
    if (existing) return { envelope: existing, created: false };

    const id = input.handoffId ?? `hnd_${randomUUID()}`;
    const acceptance = input.acceptance ?? 'unknown';
    const suggested = input.suggestedDelivery ?? suggestedFor(input.status, acceptance);
    const freshness = JSON.stringify({
      produced_at: nowIso,
      valid_until: validUntil,
      sources: input.sources ?? [input.runId],
    });
    const structured = resolveStructuredHandoff({
      handoffId: id,
      runId: input.runId,
      ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
      goal: input.goal,
      status: input.status,
      summaryMd: canonicalSummaryMd,
      acceptance,
      ...(input.artifacts ? { artifacts: input.artifacts } : {}),
      ...(input.structuredHandoff ? { structuredHandoff: input.structuredHandoff } : {}),
      ...(input.structuredJson ? { structuredJson: input.structuredJson } : {}),
    });

    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO subagent_handoffs (
             handoff_id, run_id, parent_run_id, thread_id, structured_json,
             presentation_title, presentation_text, content_hash, envelope_status, acceptance,
             freshness_json, suggested_delivery, decision, delivery_status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, ?)`,
        )
        .run(
          id,
          input.runId,
          input.parentRunId ?? null,
          input.threadId,
          JSON.stringify(structured),
          projectModelText(input.goal).trim().slice(0, 240) || input.goal.slice(0, 240),
          canonicalSummaryMd,
          contentHash,
          input.status,
          acceptance,
          freshness,
          suggested,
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

    const created = this.canonicalById(id);
    if (!created) throw new Error('Missing handoff after insert');
    return { envelope: created, created: true };
  }

  getByRun(runId: string): HandoffEnvelope | null {
    return this.canonicalByRun(runId) ?? readLegacyHandoffByRun(this.db, runId);
  }

  /** Reads the persisted structured SubagentHandoff (ADR-0041); legacy rows return null. */
  getStructuredByRun(runId: string): SubagentHandoff | null {
    return this.canonicalByRun(runId)?.structured ?? null;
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
    const existing = this.canonicalByRun(input.runId);
    const suggested = input.suggestedDelivery ?? suggestedFor(input.status, input.acceptance);
    const title = projectModelText(input.goal).trim().slice(0, 240) || input.goal.slice(0, 240);
    if (existing) {
      const structured =
        input.structuredHandoff ??
        existing.structured ??
        buildMinimalStructuredHandoff({
          handoffId: existing.id,
          runId: input.runId,
          ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
          goal: input.goal,
          status: input.status,
          acceptance: input.acceptance,
        });
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            `UPDATE subagent_handoffs
             SET parent_run_id = COALESCE(?, parent_run_id), structured_json = ?,
                 presentation_title = ?, presentation_text = ?, content_hash = ?,
                 envelope_status = ?, acceptance = ?, freshness_json = ?,
                 suggested_delivery = ?, updated_at = ?
             WHERE handoff_id = ?`,
          )
          .run(
            input.parentRunId ?? null,
            JSON.stringify(structured),
            title,
            canonicalSummaryMd,
            contentHash,
            input.status,
            input.acceptance,
            freshness,
            suggested,
            nowIso,
            existing.id,
          );
      });
      const updated = this.canonicalById(existing.id);
      if (!updated) throw new Error('Missing handoff after presentation update');
      return updated;
    }
    const id = input.handoffId ?? `hnd_${randomUUID()}`;
    const structured = resolveStructuredHandoff({
      handoffId: id,
      runId: input.runId,
      ...(input.parentRunId !== undefined ? { parentRunId: input.parentRunId } : {}),
      goal: input.goal,
      status: input.status,
      summaryMd: canonicalSummaryMd,
      acceptance: input.acceptance,
      ...(input.structuredHandoff ? { structuredHandoff: input.structuredHandoff } : {}),
    });
    withImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO subagent_handoffs (
             handoff_id, run_id, parent_run_id, thread_id, structured_json,
             presentation_title, presentation_text, content_hash, envelope_status, acceptance,
             freshness_json, suggested_delivery, decision, delivery_status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, ?)`,
        )
        .run(
          id,
          input.runId,
          input.parentRunId ?? null,
          input.threadId,
          JSON.stringify(structured),
          title,
          canonicalSummaryMd,
          contentHash,
          input.status,
          input.acceptance,
          freshness,
          suggested,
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
          structured: true,
        },
        createdAt: nowIso,
      });
    });
    const created = this.canonicalById(id);
    if (!created) throw new Error('Missing handoff after presentation insert');
    return created;
  }

  getById(id: string): HandoffEnvelope | null {
    return this.canonicalById(id) ?? readLegacyHandoffById(this.db, id);
  }

  listForThread(threadId: string, limit = 50): readonly HandoffEnvelope[] {
    const canonical = (
      this.db
        .prepare(
          'SELECT * FROM subagent_handoffs WHERE thread_id = ? AND parent_run_id IS NULL ORDER BY created_at DESC LIMIT ?',
        )
        .all(threadId, limit) as unknown as SubagentHandoffRow[]
    ).map(rowToEnvelope);
    const canonicalRunIds = new Set(canonical.map((item) => item.run_id));
    const legacy = listLegacyHandoffsForThread(this.db, threadId, limit).filter(
      (item) => !canonicalRunIds.has(item.run_id),
    );
    return [...canonical, ...legacy]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit);
  }

  private updateDecision(
    id: string,
    decision: HandoffDecision,
    deliveryStatus: HandoffDeliveryStatus,
    nowIso: string,
    markDelivered: boolean,
  ): HandoffEnvelope {
    withImmediateTx(this.db, () => {
      const result = this.db
        .prepare(
          `UPDATE subagent_handoffs
           SET decision = ?, delivery_status = ?, decided_at = COALESCE(decided_at, ?),
               delivered_at = CASE WHEN ? THEN COALESCE(delivered_at, ?) ELSE delivered_at END,
               updated_at = ?
           WHERE handoff_id = ?`,
        )
        .run(decision, deliveryStatus, nowIso, markDelivered ? 1 : 0, nowIso, nowIso, id);
      if (result.changes === 0) {
        throw new Error('Legacy handoffs are read-only in release N');
      }
    });
    const updated = this.canonicalById(id);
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

    const normalized = normalizeSummary(handoff.presentation_text);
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
          `SELECT handoff_id FROM subagent_handoffs
           WHERE thread_id = ? AND handoff_id != ? AND content_hash = ?
             AND delivery_status = 'delivered' AND created_at >= ?
           LIMIT 1`,
        )
        .get(handoff.thread_id, handoff.id, handoff.content_hash, cutoff) as
        { handoff_id: string } | undefined;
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
        title: handoff.title,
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
