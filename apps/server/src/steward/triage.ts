import type { DatabaseSync } from 'node:sqlite';
import { withImmediateTx } from '../db/index.js';
import {
  AttentionGate,
  isIsoInQuietHours,
  readProactivePolicy,
  type AttentionCandidateInput,
  type AttentionFeedback,
  type AttentionKind,
  type AttentionQueueRow,
  type SurfaceTarget,
} from './attention-gate.js';
import { readLegacyHandoffByRun } from './legacy-handoff-adapter.js';

export {
  AttentionGate,
  isIsoInQuietHours,
  readProactivePolicy,
  type AttentionCandidateInput,
  type AttentionFeedback,
  type AttentionKind,
  type AttentionQueueRow,
  type SurfaceTarget,
};

export type TriageCandidateInput = AttentionCandidateInput;

/**
 * Backwards-compatible Steward-facing name for the standalone Attention Gate. New code
 * should use `AttentionGate` directly; `evaluateAndEnqueue` and capsule queries delegate
 * to the gate so every caller shares the same dedupe/budget/feedback policy.
 */
export class AttentionTriageEngine {
  private readonly gate: AttentionGate;

  constructor(
    private readonly db: DatabaseSync,
    options: { readonly dataDir?: string | undefined } = {},
  ) {
    this.gate = new AttentionGate(db, options);
  }

  get attentionGate(): AttentionGate {
    return this.gate;
  }

  evaluateAndEnqueue(input: TriageCandidateInput): AttentionQueueRow {
    return this.gate.evaluateAndEnqueue(input);
  }

  getCapsuleItems(limit = 20): readonly AttentionQueueRow[] {
    return this.gate.getCapsuleItems(limit);
  }

  getDigestItems(limit = 30): readonly AttentionQueueRow[] {
    return this.gate.getDigestItems(limit);
  }

  recordFeedback(
    attentionId: string,
    feedback: AttentionFeedback,
    nowIso = new Date().toISOString(),
  ): AttentionQueueRow {
    return this.gate.recordFeedback(attentionId, feedback, nowIso);
  }

  expireStale(nowIso = new Date().toISOString()): number {
    return this.gate.expireStale(nowIso);
  }

  resolveAttention(
    filter: {
      readonly attentionId?: string | undefined;
      readonly refId?: string | undefined;
      readonly kind?: AttentionKind | undefined;
      readonly dedupeKey?: string | undefined;
    },
    nowIso = new Date().toISOString(),
    reason = 'resolved',
  ): number {
    return this.gate.resolveAttention(filter, nowIso, reason);
  }

  /**
   * Consumes legacy background `attention.run_completed` signals (the pool no longer
   * enqueues new ones; delivery runs once through Handoff → Gate). Any pending legacy
   * signal still gets marked done without enqueuing duplicate attention for runs handled
   * by a handoff, child runs, or runs that already have an attention row.
   */
  reconcileRunCompletion(
    runId?: string,
    nowIso = new Date().toISOString(),
  ): readonly AttentionQueueRow[] {
    const signals = (
      runId
        ? this.db
            .prepare(
              `SELECT id, run_id, payload_json FROM router_signals
               WHERE signal_type = 'attention.run_completed' AND status = 'pending' AND run_id = ?`,
            )
            .all(runId)
        : this.db
            .prepare(
              `SELECT id, run_id, payload_json FROM router_signals
               WHERE signal_type = 'attention.run_completed' AND status = 'pending'
               ORDER BY created_at ASC LIMIT 20`,
            )
            .all()
    ) as Array<{ id: string; run_id: string | null; payload_json: string }>;

    const triaged: AttentionQueueRow[] = [];
    for (const sig of signals) {
      let title = '任务有新进展';
      let urgency = 0.52;
      try {
        const payload = JSON.parse(sig.payload_json) as { title?: string; status?: string };
        if (payload.title) title = payload.title;
        if (payload.status === 'failed') urgency = 0.82;
      } catch {
        // Use defaults
      }

      let handledElsewhere = false;
      if (sig.run_id) {
        // Every handoff decision (send/skip/suppress/pending) owns its run's delivery exit;
        // child runs report to their parent and never surface as standalone alerts; a run
        // that was deleted is stale; an existing attention row (resolved or not) dedupes.
        const handoff = this.db
          .prepare('SELECT handoff_id FROM subagent_handoffs WHERE run_id = ? LIMIT 1')
          .get(sig.run_id) as { handoff_id: string } | undefined;
        const runRow = this.db
          .prepare('SELECT parent_run_id FROM runs WHERE id = ?')
          .get(sig.run_id) as { parent_run_id: string | null } | undefined;
        const existingAttention = this.db
          .prepare(
            `SELECT id FROM attention_queue
             WHERE ref_id = ? AND kind = 'run_alert'
               AND dedupe_key IN (?, ?)
             LIMIT 1`,
          )
          .get(sig.run_id, `handoff:${sig.run_id}`, `run_completed:${sig.run_id}`) as
          { id: string } | undefined;
        const legacyHandoff = readLegacyHandoffByRun(this.db, sig.run_id);
        handledElsewhere = Boolean(
          handoff || legacyHandoff || runRow?.parent_run_id || !runRow || existingAttention,
        );
      }
      if (!handledElsewhere) {
        const row = this.gate.evaluateAndEnqueue({
          kind: 'run_alert',
          refId: sig.run_id ?? sig.id,
          title,
          urgency,
          actionability: 0.65,
          dedupeKey: sig.run_id ? `run_completed:${sig.run_id}` : null,
          nowIso,
        });
        triaged.push(row);
      }

      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            "UPDATE router_signals SET status = 'done', processed_at = ?, updated_at = ? WHERE id = ?",
          )
          .run(nowIso, nowIso, sig.id);
      });
    }
    return triaged;
  }
}
