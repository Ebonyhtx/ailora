import type { DatabaseSync } from 'node:sqlite';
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
}
