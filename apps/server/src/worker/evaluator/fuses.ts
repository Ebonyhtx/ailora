import {
  EVAL_FUSE_COMPACTION_LIMIT,
  EVAL_FUSE_REPEAT_LIMIT,
  EVAL_FUSE_REPEAT_WINDOW,
} from '@ailora/protocol';
import { sha256Text, stableStringify } from './evidence.js';

export type EvaluatorFuseKind =
  'repeated_tool_call' | 'compaction_no_progress' | 'oscillation_detected';

export interface EvaluatorFuseResult {
  readonly triggered: boolean;
  readonly kind?: EvaluatorFuseKind | undefined;
  readonly reason?: string | undefined;
}

interface ToolObservation {
  readonly fingerprint: string;
}

/**
 * Evaluator fuse set: (1) 20-step sliding window repeated (tool,args,result_hash);
 * (2) consecutive compaction cycles with no effective action; (3) repair A→B→A failure
 * fingerprint oscillation helper used by the orchestrator repair loop.
 */
export class EvaluatorFuses {
  private readonly observations: ToolObservation[] = [];
  private compactionStreak = 0;
  private triggered: EvaluatorFuseResult = { triggered: false };

  observeToolCall(name: string, args: unknown, result: unknown): EvaluatorFuseResult {
    if (this.triggered.triggered) return this.triggered;
    const fingerprint = `${name}|${stableStringify(args)}|${sha256Text(stableStringify(result)).slice(0, 32)}`;
    this.observations.push({ fingerprint });
    if (this.observations.length > EVAL_FUSE_REPEAT_WINDOW * 2) {
      this.observations.splice(0, this.observations.length - EVAL_FUSE_REPEAT_WINDOW * 2);
    }
    const window = this.observations.slice(-EVAL_FUSE_REPEAT_WINDOW);
    const counts = new Map<string, number>();
    for (const item of window) {
      const next = (counts.get(item.fingerprint) ?? 0) + 1;
      counts.set(item.fingerprint, next);
      if (next >= EVAL_FUSE_REPEAT_LIMIT) {
        this.triggered = {
          triggered: true,
          kind: 'repeated_tool_call',
          reason: `same tool/args/result repeated ${next} times within ${EVAL_FUSE_REPEAT_WINDOW} steps`,
        };
        return this.triggered;
      }
    }
    return { triggered: false };
  }

  observeCompactionCycle(hadEffectiveAction: boolean): EvaluatorFuseResult {
    if (this.triggered.triggered) return this.triggered;
    if (hadEffectiveAction) {
      this.compactionStreak = 0;
      return { triggered: false };
    }
    this.compactionStreak += 1;
    if (this.compactionStreak >= EVAL_FUSE_COMPACTION_LIMIT) {
      this.triggered = {
        triggered: true,
        kind: 'compaction_no_progress',
        reason: `no effective action across ${this.compactionStreak} consecutive compaction cycles`,
      };
    }
    return this.triggered;
  }

  state(): EvaluatorFuseResult {
    return this.triggered;
  }
}

/**
 * Returns true when the current failure fingerprint set oscillates (F_k == F_{k-2} for a
 * non-empty set) or fails to shrink across two consecutive repair rounds (same count or more
 * defects than the previous round). An empty current set means the repair cleared all defects.
 */
export function detectFailureOscillation(fingerprints: readonly (readonly string[])[]): {
  readonly oscillating: boolean;
  readonly reason?: string | undefined;
} {
  const sets = fingerprints.map((items) => [...new Set(items.filter(Boolean))].sort());
  if (sets.length < 2) return { oscillating: false };
  const current = sets[sets.length - 1] ?? [];
  if (current.length === 0) return { oscillating: false };
  const currentKey = current.join('|');
  if (sets.length >= 3) {
    const twoBack = sets[sets.length - 3] ?? [];
    if (twoBack.length > 0 && twoBack.join('|') === currentKey) {
      return { oscillating: true, reason: 'repair_failure_fingerprint_aba_oscillation' };
    }
  }
  const previous = sets[sets.length - 2] ?? [];
  // Require two consecutive repair rounds without improvement (three recorded failure
  // sets: initial + two repair outcomes) before triggering the no-improvement fuse.
  if (sets.length >= 3) {
    const twoBack = sets[sets.length - 3] ?? [];
    if (
      previous.length > 0 &&
      twoBack.length > 0 &&
      current.length >= previous.length &&
      previous.length >= twoBack.length
    ) {
      return { oscillating: true, reason: 'repair_failure_fingerprint_no_improvement' };
    }
  }
  return { oscillating: false };
}
