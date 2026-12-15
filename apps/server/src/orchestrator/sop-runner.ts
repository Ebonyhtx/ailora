import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  SopSpecSchema,
  type SopSpec,
  type StepExecutionResult,
} from '@ailora/protocol';
import type { ApprovalGate } from '../approval/index.js';
import type { RunRow, RunStore } from './checkpointer.js';

export type SopStepSpec = SopSpec['steps'][number];

export type SopStepExecutor = (input: {
  readonly run: RunRow;
  readonly step: SopStepSpec;
  readonly attempt: number;
  readonly contextByStep: Readonly<Record<string, Record<string, unknown>>>;
  readonly signal?: AbortSignal | undefined;
}) => Promise<StepExecutionResult>;

export interface SopRunExecutionResult {
  readonly run: RunRow;
  readonly status: RunRow['status'];
  readonly awaitingApprovalId?: string | undefined;
}

/**
 * Validates and topologically orders an SOP DAG cleanly (`ERR_VALIDATION` on cycles or missing deps).
 */
export function orderSopSteps(rawSpec: SopSpec): readonly SopStepSpec[] {
  const parsed = SopSpecSchema.safeParse(rawSpec);
  if (!parsed.success) {
    throw new AiloraError('ERR_VALIDATION', 'Invalid SOP DAG specification', {
      details: { issues: parsed.error.issues },
    });
  }
  const spec = parsed.data;

  const byId = new Map<string, SopStepSpec>();
  for (const step of spec.steps) {
    if (byId.has(step.step_id)) {
      throw new AiloraError('ERR_VALIDATION', `Duplicate SOP step_id "${step.step_id}"`);
    }
    byId.set(step.step_id, step);
  }

  for (const step of spec.steps) {
    for (const dep of step.depends_on) {
      if (!byId.has(dep)) {
        throw new AiloraError(
          'ERR_VALIDATION',
          `SOP step "${step.step_id}" depends on unknown step "${dep}"`,
        );
      }
    }
  }

  const ordered: SopStepSpec[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (stepId: string) => {
    if (visited.has(stepId)) return;
    if (visiting.has(stepId)) {
      throw new AiloraError('ERR_VALIDATION', `Cyclic dependency detected in SOP at "${stepId}"`);
    }
    visiting.add(stepId);
    const step = byId.get(stepId);
    if (step) {
      for (const dep of step.depends_on) {
        visit(dep);
      }
      ordered.push(step);
    }
    visiting.delete(stepId);
    visited.add(stepId);
  };

  for (const step of spec.steps) {
    visit(step.step_id);
  }

  return ordered;
}

function getRunSpentUsd(db: DatabaseSync, runId: string): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM model_usage WHERE run_id = ?')
    .get(runId) as { spent: number };
  return row.spent;
}

/**
 * Deterministic SOP/DAG workflow runner enforcing atomic step idempotency keys, budget caps,
 * `HumanGate` approval pauses, bounded retries, and 3-reopen incident escalation.
 */
export class SopDagRunner {
  constructor(
    private readonly db: DatabaseSync,
    private readonly store: RunStore,
    private readonly approvalGate?: ApprovalGate | undefined,
  ) {}

  async execute(input: {
    readonly runId: string;
    readonly spec: SopSpec;
    readonly stepExecutor: SopStepExecutor;
    readonly approvedGateIdsByStep?: Readonly<Record<string, string>> | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<SopRunExecutionResult> {
    const orderedSteps = orderSopSteps(input.spec);
    let run = this.store.requireRun(input.runId);
    const startedMs = Date.parse(run.created_at);

    if (run.status === 'paused') {
      // A paused run is resumed by moving it to `running + resume_pending` through
      // ConcurrentRunPool.resumeRun; direct execution must not silently unpause it.
      return { run, status: run.status };
    }
    if (run.status === 'queued' || run.status === 'failed') {
      run = this.store.transitionRun(run.id, 'running', {
        leaseOwner: 'local-orchestrator',
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    } else if (run.status === 'awaiting_approval') {
      run = this.store.transitionRun(run.id, 'running', {
        leaseOwner: 'local-orchestrator',
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        reason: 'resumed_from_approval',
      });
    } else if (run.status !== 'running') {
      return { run, status: run.status };
    }

    const contextByStep: Record<string, Record<string, unknown>> = {};

    for (let idx = 0; idx < orderedSteps.length; idx++) {
      const step = orderedSteps[idx];
      if (!step) continue;

      if (input.signal?.aborted) {
        const current = this.store.requireRun(run.id);
        if (current.status === 'paused') {
          return { run: current, status: current.status };
        }
        const stopped = this.store.requestExplicitStop(run.id);
        return { run: stopped, status: stopped.status };
      }

      if (Date.now() - startedMs > run.timeout_ms) {
        const timedOut = this.store.transitionRun(run.id, 'failed', {
          reason: 'run_timeout_exceeded',
        });
        return { run: timedOut, status: timedOut.status };
      }

      if (getRunSpentUsd(this.db, run.id) > run.max_cost_usd) {
        const overBudget = this.store.transitionRun(run.id, 'escalated', {
          reason: 'run_cost_budget_exceeded',
        });
        return { run: overBudget, status: overBudget.status };
      }

      const idempotencyKey = step.idempotency_key_template
        .replaceAll('{run_id}', run.id)
        .replaceAll('{step_id}', step.step_id);

      const reservation = this.store.reserveStep({
        runId: run.id,
        stepIndex: idx,
        name: step.name,
        capability: step.capability,
        idempotencyKey,
      });

      if (reservation.alreadySucceeded) {
        const savedCtx = this.db
          .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
          .get(run.id, `step.${step.step_id}`) as { value_json: string } | undefined;
        if (savedCtx) {
          const parsed = JSON.parse(savedCtx.value_json) as { outputs?: Record<string, unknown> };
          contextByStep[step.step_id] = parsed.outputs ?? {};
        }
        continue;
      }

      if (step.human_gate?.required && !input.approvedGateIdsByStep?.[step.step_id]) {
        const pausedStep: StepExecutionResult = {
          step_id: step.step_id,
          attempt: 1,
          status: 'interrupted',
          summary: `Awaiting approval for ${step.name}`,
          outputs: {},
          artifacts: [],
          interrupt: {
            awaiting: 'approval',
            expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
            approval_request: {
              connector: step.capability,
              destination: `sop:${input.spec.sop_id}`,
              use_case: step.human_gate.use_case,
              impact_summary: `SOP step "${step.name}" requires confirmation`,
              risk_tier: step.human_gate.risk_tier,
              allowed_scopes: step.human_gate.risk_tier === 'high' ? ['once'] : ['once', 'run'],
            },
          },
        };
        this.store.completeStep(reservation.step.id, pausedStep, { nextStep: step.step_id });

        let awaitingApprovalId: string | undefined;
        if (this.approvalGate) {
          const created = this.approvalGate.createPendingApproval({
            runId: run.id,
            cardMessageId: `card_${reservation.step.id}`,
            idempotencyKey: `apr_${idempotencyKey}`,
            connector: step.capability,
            destination: `sop:${input.spec.sop_id}`,
            useCase: step.human_gate.use_case,
            impactSummary: pausedStep.summary,
            riskTier: step.human_gate.risk_tier,
            scope: 'once',
          });
          awaitingApprovalId = created.id;
        }

        const suspended = this.store.transitionRun(run.id, 'awaiting_approval', {
          nextStep: step.step_id,
          reason: `human_gate:${step.step_id}`,
        });
        return {
          run: suspended,
          status: suspended.status,
          ...(awaitingApprovalId !== undefined ? { awaitingApprovalId } : {}),
        };
      }

      const maxAttempts = step.retry_policy?.max_attempts ?? 1;
      let stepCompleted = false;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const result = await input.stepExecutor({
          run,
          step,
          attempt,
          contextByStep,
          signal: input.signal,
        });

        if (input.signal?.aborted) {
          const current = this.store.requireRun(run.id);
          if (current.status === 'paused') {
            return { run: current, status: current.status };
          }
        }

        this.store.completeStep(reservation.step.id, result, {
          nextStep: orderedSteps[idx + 1]?.step_id ?? null,
        });

        if (result.status === 'succeeded') {
          contextByStep[step.step_id] = result.outputs;
          stepCompleted = true;
          break;
        }

        if (result.status === 'interrupted') {
          let awaitingApprovalId: string | undefined;
          if (
            result.interrupt?.awaiting === 'approval' &&
            result.interrupt.approval_request &&
            this.approvalGate
          ) {
            const req = result.interrupt.approval_request;
            const created = this.approvalGate.createPendingApproval({
              runId: run.id,
              cardMessageId: `card_${reservation.step.id}`,
              idempotencyKey: `apr_${idempotencyKey}`,
              connector: req.connector,
              destination: req.destination,
              useCase: req.use_case,
              impactSummary: req.impact_summary,
              scriptPreview: req.script_preview,
              riskTier: req.risk_tier,
              scope: req.allowed_scopes[0] ?? 'once',
            });
            awaitingApprovalId = created.id;
          }
          const paused = this.store.transitionRun(run.id, 'awaiting_approval', {
            nextStep: step.step_id,
            reason: `step_interrupted:${step.step_id}`,
          });
          return {
            run: paused,
            status: paused.status,
            ...(awaitingApprovalId !== undefined ? { awaitingApprovalId } : {}),
          };
        }

        const errCode = result.error?.code ?? 'ERR_INTERNAL';
        const incident = this.store.recordIncident(
          run.id,
          'sop_step_failure',
          `${step.step_id}:${errCode}`,
        );
        if (incident.escalated) {
          const escalatedRun = this.store.requireRun(run.id);
          return { run: escalatedRun, status: escalatedRun.status };
        }

        if (!result.error?.retryable || attempt >= maxAttempts) {
          const failedRun = this.store.transitionRun(run.id, 'failed', {
            reason: `step_failed:${step.step_id}:${errCode}`,
          });
          return { run: failedRun, status: failedRun.status };
        }
      }

      if (!stepCompleted) {
        const failedRun = this.store.requireRun(run.id);
        return { run: failedRun, status: failedRun.status };
      }
    }

    if (input.signal?.aborted) {
      const current = this.store.requireRun(run.id);
      if (current.status === 'paused') {
        return { run: current, status: current.status };
      }
    }

    const done = this.store.transitionRun(run.id, 'completed', {
      checkpointState: { completed_steps: orderedSteps.map((s) => s.step_id), contextByStep },
      nextStep: null,
      reason: 'sop_completed',
    });
    return { run: done, status: done.status };
  }
}
