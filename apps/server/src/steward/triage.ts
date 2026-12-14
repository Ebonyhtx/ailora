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

  /**
   * Consumes background `attention.run_completed` signals produced by `ConcurrentRunPool`,
   * routing non-intrusive triage updates without directly messaging clients.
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
