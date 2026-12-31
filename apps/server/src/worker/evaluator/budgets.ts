import type { DatabaseSync } from 'node:sqlite';
import {
  EVAL_BUDGETS,
  EVAL_ELASTICITY_DEFAULT,
  EVAL_ELASTICITY_MAX,
  EVAL_ELASTICITY_MIN,
  EvalBudgetTierSchema,
  EvaluatorBudgetStateSchema,
  type EvalBudgetTier,
  type EvaluatorBudgetState,
} from '@ailora/protocol';

export interface EvaluatorBudgetDecision {
  readonly action: 'continue' | 'checkpoint_continue' | 'stop';
  readonly reason?: 'hard_budget_exhausted' | 'budget_checkpoint' | undefined;
  readonly state: EvaluatorBudgetState;
}

export interface SelectBudgetTierInput {
  readonly deliverableCount?: number | undefined;
  readonly artifactKind?: string | undefined;
  readonly artifactKinds?: readonly string[] | undefined;
  readonly explicitTier?: string | undefined;
  readonly flags?:
    | {
        readonly cross_artifact_consistency?: boolean | undefined;
        readonly external_fact_check?: boolean | undefined;
        readonly dynamic_content?: boolean | undefined;
        readonly interactive_semantics?: boolean | undefined;
        readonly user_intent_alignment?: boolean | undefined;
      }
    | undefined;
  readonly deepSignal?: boolean | undefined;
}

export function selectEvaluatorBudgetTier(input: SelectBudgetTierInput): EvalBudgetTier {
  if (input.explicitTier) {
    const parsed = EvalBudgetTierSchema.safeParse(input.explicitTier);
    if (parsed.success) return parsed.data;
  }
  const kinds =
    input.artifactKinds && input.artifactKinds.length > 0
      ? [...input.artifactKinds]
      : input.artifactKind
        ? [input.artifactKind]
        : [];
  const count = input.deliverableCount ?? kinds.length;
  const flags = input.flags ?? {};
  const anyDeepFlag =
    flags.cross_artifact_consistency === true || flags.external_fact_check === true;
  const anyStandardFlag =
    flags.dynamic_content === true ||
    flags.interactive_semantics === true ||
    flags.user_intent_alignment === true;
  const requiresDeep =
    input.deepSignal === true ||
    count > 1 ||
    anyDeepFlag ||
    kinds.some((kind) => kind === 'app_bundle' || kind === 'code_patch');
  if (requiresDeep) return 'deep';
  const lightEligible =
    count <= 1 &&
    !anyStandardFlag &&
    (kinds.length === 0 ||
      kinds.every((kind) =>
        ['markdown_document', 'plain_text_document', 'json_data', 'csv_data'].includes(kind),
      ));
  return lightEligible ? 'light' : 'standard';
}

export function clampElasticity(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return EVAL_ELASTICITY_DEFAULT;
  return Math.min(EVAL_ELASTICITY_MAX, Math.max(EVAL_ELASTICITY_MIN, value));
}

function getRootRunId(db: DatabaseSync, runId: string): string {
  let cursor = runId;
  const seen = new Set<string>();
  const stmt = db.prepare('SELECT parent_run_id FROM runs WHERE id = ?');
  while (!seen.has(cursor)) {
    seen.add(cursor);
    const row = stmt.get(cursor) as { parent_run_id: string | null } | undefined;
    if (!row?.parent_run_id) return cursor;
    cursor = row.parent_run_id;
  }
  return cursor;
}

function subtreeCostUsd(db: DatabaseSync, rootRunId: string): number {
  try {
    const row = db
      .prepare(
        `WITH RECURSIVE task_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT r.id FROM runs r JOIN task_tree t ON r.parent_run_id = t.id
         ),
         cost_runs(id) AS (
           SELECT id FROM task_tree
           UNION
           SELECT rc.run_id
           FROM run_context rc
           JOIN runs r ON r.id = rc.run_id
           WHERE rc.key = 'task_meta'
             AND r.agent_role = 'verifier'
             AND json_valid(rc.value_json)
             AND (
               json_extract(rc.value_json, '$.evaluator_task_root_run_id') = ?
               OR json_extract(rc.value_json, '$.subject_run_id') IN (SELECT id FROM task_tree)
             )
         )
         SELECT COALESCE(SUM(cost_usd), 0) AS total FROM model_usage
         WHERE run_id IN (SELECT id FROM cost_runs)`,
      )
      .get(rootRunId, rootRunId) as { total: number } | undefined;
    const total = Number(row?.total ?? 0);
    return Number.isFinite(total) ? total : Number.POSITIVE_INFINITY;
  } catch {
    // Cost accounting must fail closed: an unreadable subtree total is treated as exhausted.
    return Number.POSITIVE_INFINITY;
  }
}

function runCostUsd(db: DatabaseSync, runId: string): number {
  try {
    const row = db
      .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM model_usage WHERE run_id = ?')
      .get(runId) as { total: number } | undefined;
    const total = Number(row?.total ?? 0);
    return Number.isFinite(total) ? total : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * Elastic evaluator budget controller (ADR-0069 Phase 3). Hard cap is always bounded by the
 * task root run's max_cost_usd using recursive subtree SUM(model_usage.cost_usd); soft
 * envelopes are derived from light/standard/deep reference calls/time, elasticity, and
 * observed model pricing (actual per-call cost). Soft checkpoints auto-continue only while
 * evidence grows, otherwise pause as budget_checkpoint; they never relax the hard cap.
 */
export class EvaluatorBudgetController {
  readonly runId: string;
  readonly rootRunId: string;
  readonly tier: EvalBudgetTier;
  readonly elasticity: number;
  readonly startedAtMs: number;
  private state: EvaluatorBudgetState;
  private lastCheckpointEvidenceCount: number;
  private lastRunCostUsd: number;

  constructor(
    private readonly db: DatabaseSync,
    params: {
      readonly runId: string;
      readonly tier: EvalBudgetTier;
      readonly elasticity?: number | undefined;
      readonly evidenceCount?: number | undefined;
      readonly startedAtMs?: number | undefined;
      /** Optional task root when the evaluator runs as a root sibling of the subject run. */
      readonly taskRootRunId?: string | undefined;
    },
  ) {
    this.runId = params.runId;
    this.rootRunId = params.taskRootRunId ?? getRootRunId(db, params.runId);
    this.tier = params.tier;
    this.elasticity = clampElasticity(params.elasticity);
    this.startedAtMs = params.startedAtMs ?? Date.now();
    this.lastCheckpointEvidenceCount = params.evidenceCount ?? 0;
    const initialRunCost = runCostUsd(db, this.runId);
    this.lastRunCostUsd = Number.isFinite(initialRunCost) ? initialRunCost : 0;
    const stored = this.loadStored() ?? this.buildInitialState();
    this.state = stored;
  }

  private loadStored(): EvaluatorBudgetState | null {
    try {
      const row = this.db
        .prepare('SELECT evaluator_budget_json FROM task_acceptance_state WHERE root_run_id = ?')
        .get(this.rootRunId) as { evaluator_budget_json: string } | undefined;
      if (!row?.evaluator_budget_json || row.evaluator_budget_json === '{}') return null;
      const parsed = EvaluatorBudgetStateSchema.safeParse(JSON.parse(row.evaluator_budget_json));
      if (!parsed.success) return null;
      if (parsed.data.tier !== this.tier) return null;
      return parsed.data;
    } catch {
      return null;
    }
  }

  private buildInitialState(): EvaluatorBudgetState {
    const envelope = EVAL_BUDGETS[this.tier];
    const rootRow = this.db
      .prepare('SELECT max_cost_usd FROM runs WHERE id = ?')
      .get(this.rootRunId) as { max_cost_usd: number } | undefined;
    const maxCost = Number(rootRow?.max_cost_usd ?? 0);
    let hardRemaining: number | null;
    if (maxCost > 0) {
      const subtree = subtreeCostUsd(this.db, this.rootRunId);
      hardRemaining = Number.isFinite(subtree) ? Math.max(0, maxCost - subtree) : 0;
    } else {
      hardRemaining = null;
    }
    const state: EvaluatorBudgetState = {
      version: 1,
      tier: this.tier,
      elasticity: this.elasticity,
      reference: { calls: envelope.calls, time_ms: envelope.time_ms },
      soft: {
        calls: Math.max(1, Math.ceil(envelope.calls * this.elasticity)),
        time_ms: Math.max(1000, Math.ceil(envelope.time_ms * this.elasticity)),
        cost_usd: null,
      },
      hard: {
        cost_usd: hardRemaining,
        remaining_task_usd: hardRemaining,
      },
      consumed: { calls: 0, cost_usd: this.lastRunCostUsd, time_ms: 0 },
      continuations: 0,
      user_added: { cost_usd: 0 },
      checkpoint: { state: 'none', last_at: null },
    };
    this.state = state;
    this.persist();
    return state;
  }

  private persist(): void {
    try {
      const nowIso = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO task_acceptance_state (root_run_id, evaluator_budget_json, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(root_run_id) DO UPDATE SET
             evaluator_budget_json = excluded.evaluator_budget_json,
             updated_at = excluded.updated_at`,
        )
        .run(this.rootRunId, JSON.stringify(this.state), nowIso);
    } catch {
      // Budget persistence is best-effort; in-memory state still gates this run.
    }
  }

  stateSnapshot(): EvaluatorBudgetState {
    return this.state;
  }

  /**
   * Keeps the hard cap synchronized with recursive subtree SUM(model_usage.cost_usd) against
   * the task root run's max_cost_usd. hard.cost_usd is always the remaining spendable budget
   * (<= run.max_cost_usd); it never relaxes the task-level hard gate in llm/gateway.ts.
   */
  private refreshHardCap(): void {
    try {
      const rootRow = this.db
        .prepare('SELECT max_cost_usd FROM runs WHERE id = ?')
        .get(this.rootRunId) as { max_cost_usd: number } | undefined;
      const maxCost = Number(rootRow?.max_cost_usd ?? 0);
      if (!(maxCost > 0)) {
        this.state = {
          ...this.state,
          hard: {
            ...this.state.hard,
            cost_usd: null,
            remaining_task_usd: null,
          },
        };
        return;
      }
      const subtree = subtreeCostUsd(this.db, this.rootRunId);
      const remaining = Number.isFinite(subtree) ? Math.max(0, maxCost - subtree) : 0;
      this.state = {
        ...this.state,
        hard: {
          ...this.state.hard,
          cost_usd: remaining,
          remaining_task_usd: remaining,
        },
      };
    } catch {
      this.state = {
        ...this.state,
        hard: {
          ...this.state.hard,
          cost_usd: 0,
          remaining_task_usd: 0,
        },
      };
    }
  }

  recordToolCall(): void {
    this.state = {
      ...this.state,
      consumed: {
        ...this.state.consumed,
        calls: this.state.consumed.calls + 1,
      },
    };
  }

  /**
   * Records an explicit out-of-band user budget addition. It extends only the soft envelope
   * (never the hard `run.max_cost_usd` / subtree cap) so a budget checkpoint can resume.
   */
  noteUserAddition(costUsd: number): void {
    if (!(costUsd > 0) || !Number.isFinite(costUsd)) return;
    const current = this.state.user_added?.cost_usd ?? 0;
    const envelope = this.state.reference;
    const softCost = this.state.soft.cost_usd;
    this.state = {
      ...this.state,
      soft: {
        calls: this.state.soft.calls + envelope.calls,
        time_ms: this.state.soft.time_ms + envelope.time_ms,
        cost_usd: softCost === null || softCost === undefined ? softCost : softCost + costUsd,
      },
      user_added: {
        cost_usd: current + costUsd,
      },
      checkpoint: {
        state: 'continued',
        last_at: new Date().toISOString(),
        reason: 'user_budget_added',
      },
    };
    this.persist();
  }

  /** Called before every evaluator model round. */
  check(elapsedMs: number, evidenceCount: number): EvaluatorBudgetDecision {
    this.refreshHardCap();
    const runCost = runCostUsd(this.db, this.runId);
    if (!Number.isFinite(runCost)) {
      this.state = {
        ...this.state,
        hard: { ...this.state.hard, cost_usd: 0, remaining_task_usd: 0 },
        checkpoint: {
          state: 'hard_stopped',
          last_at: new Date().toISOString(),
          reason: 'hard_budget_exhausted',
        },
      };
      this.persist();
      return { action: 'stop', reason: 'hard_budget_exhausted', state: this.state };
    }
    this.lastRunCostUsd = runCost;
    const costDelta = Math.max(0, runCost - this.state.consumed.cost_usd);
    this.state = {
      ...this.state,
      consumed: {
        calls: this.state.consumed.calls,
        cost_usd: runCost,
        time_ms: Math.max(0, Math.floor(elapsedMs)),
      },
    };
    if (this.state.consumed.calls > 0) {
      const existingSoftCost = this.state.soft.cost_usd;
      const userAddedCost = this.state.user_added?.cost_usd ?? 0;
      const avgCostPerCall = costDelta > 0 ? runCost / this.state.consumed.calls : 0;
      const computedSoftCost =
        avgCostPerCall > 0 ? avgCostPerCall * this.state.soft.calls + userAddedCost : null;
      let nextSoftCost = existingSoftCost;
      if (computedSoftCost !== null) {
        nextSoftCost =
          existingSoftCost !== null && existingSoftCost !== undefined
            ? Math.max(computedSoftCost, existingSoftCost)
            : computedSoftCost;
      }
      this.state = {
        ...this.state,
        soft: {
          ...this.state.soft,
          // A resumed/new evaluator attempt starts its own run cost at 0; preserve persisted
          // pricing thresholds and manually added user budget across subsequent rounds.
          cost_usd: nextSoftCost,
        },
      };
    }

    const remainingUsd =
      this.state.hard.remaining_task_usd !== undefined
        ? this.state.hard.remaining_task_usd
        : this.state.hard.cost_usd;
    const hardCostExceeded =
      typeof remainingUsd === 'number' && Number.isFinite(remainingUsd) && remainingUsd <= 1e-9;
    const hardCallsExceeded =
      typeof this.state.hard.max_calls === 'number' &&
      Number.isFinite(this.state.hard.max_calls) &&
      this.state.hard.max_calls > 0 &&
      this.state.consumed.calls >= this.state.hard.max_calls;
    const hardTimeExceeded =
      typeof this.state.hard.max_time_ms === 'number' &&
      Number.isFinite(this.state.hard.max_time_ms) &&
      this.state.hard.max_time_ms > 0 &&
      this.state.consumed.time_ms >= this.state.hard.max_time_ms;
    const hardExceeded = hardCostExceeded || hardCallsExceeded || hardTimeExceeded;
    if (hardExceeded) {
      this.state = {
        ...this.state,
        checkpoint: {
          state: 'hard_stopped',
          last_at: new Date().toISOString(),
          reason: 'hard_budget_exhausted',
        },
      };
      this.persist();
      return { action: 'stop', reason: 'hard_budget_exhausted', state: this.state };
    }

    const softReached =
      this.state.consumed.calls >= this.state.soft.calls ||
      this.state.consumed.time_ms >= this.state.soft.time_ms ||
      (this.state.soft.cost_usd !== null &&
        this.state.soft.cost_usd !== undefined &&
        this.state.consumed.cost_usd >= this.state.soft.cost_usd);
    if (!softReached) {
      this.persist();
      return { action: 'continue', state: this.state };
    }

    const hasProgress = evidenceCount > this.lastCheckpointEvidenceCount;
    if (!hasProgress) {
      this.state = {
        ...this.state,
        checkpoint: {
          state: 'budget_checkpoint',
          last_at: new Date().toISOString(),
          reason: 'soft_checkpoint_no_progress',
        },
      };
      this.persist();
      return { action: 'stop', reason: 'budget_checkpoint', state: this.state };
    }
    this.lastCheckpointEvidenceCount = evidenceCount;
    const envelope = this.state.reference;
    this.state = {
      ...this.state,
      soft: {
        ...this.state.soft,
        calls: this.state.soft.calls + envelope.calls,
        time_ms: this.state.soft.time_ms + envelope.time_ms,
      },
      continuations: this.state.continuations + 1,
      checkpoint: {
        state: 'continued',
        last_at: new Date().toISOString(),
        reason: 'soft_checkpoint_progress',
      },
    };
    this.persist();
    return { action: 'checkpoint_continue', state: this.state };
  }
}
