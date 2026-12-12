import type { DatabaseSync } from 'node:sqlite';
import { AiloraError, safeJsonParse, type StepExecutionResult } from '@ailora/protocol';
import { z } from 'zod';
import type { ApprovalGate } from '../approval/index.js';
import type { ModelGateway } from '../llm/index.js';
import type { RunRow, RunStore } from './checkpointer.js';

const ReactPlannerActionSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('tool_call'),
      capability: z.string().min(1),
      thought: z.string().max(400),
      args: z.record(z.unknown()),
    })
    .strict(),
  z
    .object({
      action: z.literal('finish'),
      summary: z.string().min(1).max(500),
    })
    .strict(),
]);

export type ReactAction = z.infer<typeof ReactPlannerActionSchema>;

export type ReactToolDispatcher = (input: {
  readonly run: RunRow;
  readonly round: number;
  readonly capability: string;
  readonly args: Record<string, unknown>;
  readonly signal?: AbortSignal | undefined;
}) => Promise<StepExecutionResult>;

export interface ReactExecutionResult {
  readonly run: RunRow;
  readonly summary: string;
  readonly roundsExecuted: number;
  readonly awaitingApprovalId?: string | undefined;
}

function getRunSpentUsd(db: DatabaseSync, runId: string): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM model_usage WHERE run_id = ?')
    .get(runId) as { spent: number };
  return row.spent;
}

/**
 * Bounded ReAct loop enforcing `max_rounds`, `max_cost_usd`, `timeout_ms`, incident circuit
 * breaking (`max_reopens = 3`), and optional `fast_cheap` milestone verification.
 */
export class BoundedReactRunner {
  constructor(
    private readonly db: DatabaseSync,
    private readonly store: RunStore,
    private readonly gateway: ModelGateway,
    private readonly approvalGate?: ApprovalGate | undefined,
  ) {}

  async execute(input: {
    readonly runId: string;
    readonly traceId: string;
    readonly systemPrompt: string;
    readonly goalPrompt: string;
    readonly dispatchTool: ReactToolDispatcher;
    readonly verifyMilestone?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<ReactExecutionResult> {
    let run = this.store.requireRun(input.runId);
    const startedMs = Date.parse(run.created_at);

    if (run.status === 'queued' || run.status === 'awaiting_approval' || run.status === 'failed') {
      run = this.store.transitionRun(run.id, 'running', {
        leaseOwner: 'local-react-runner',
        leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    } else if (run.status !== 'running') {
      return {
        run,
        summary: `Run already in terminal state ${run.status}`,
        roundsExecuted: run.current_round,
      };
    }

    const observations: string[] = [];

    for (let round = run.current_round + 1; round <= run.max_rounds; round++) {
      if (input.signal?.aborted) {
        const stopped = this.store.requestExplicitStop(run.id);
        return {
          run: stopped,
          summary: 'Run stopped explicitly by user',
          roundsExecuted: round - 1,
        };
      }

      if (Date.now() - startedMs > run.timeout_ms) {
        const failed = this.store.transitionRun(run.id, 'failed', { reason: 'react_timeout' });
        return { run: failed, summary: 'Run timed out cleanly', roundsExecuted: round - 1 };
      }

      if (getRunSpentUsd(this.db, run.id) > run.max_cost_usd) {
        const escalated = this.store.transitionRun(run.id, 'escalated', {
          reason: 'max_cost_usd_exceeded',
        });
        return {
          run: escalated,
          summary: 'Run escalated: cost budget ceiling reached',
          roundsExecuted: round - 1,
        };
      }

      const prompt = [
        input.goalPrompt,
        observations.length > 0 ? `Observations:\n${observations.join('\n')}` : '',
        `Round ${round} of ${run.max_rounds}. Respond strictly with JSON.`,
      ]
        .filter(Boolean)
        .join('\n\n');

      const gen = await this.gateway.generateText({
        tier: 'balanced',
        plane: 'orchestrator',
        traceId: input.traceId,
        runId: run.id,
        system: input.systemPrompt,
        prompt,
        ...(input.signal !== undefined ? { abortSignal: input.signal } : {}),
      });

      let plan: ReactAction;
      try {
        plan = safeJsonParse(gen.text, ReactPlannerActionSchema);
      } catch (err) {
        const code = err instanceof AiloraError ? err.code : 'ERR_VALIDATION';
        const incident = this.store.recordIncident(run.id, 'react_parse', code);
        observations.push(`Round ${round} planner output rejected (${code}).`);
        if (incident.escalated) {
          return {
            run: this.store.requireRun(run.id),
            summary: 'Run escalated after repeated malformed planner responses',
            roundsExecuted: round,
          };
        }
        continue;
      }

      if (plan.action === 'finish') {
        if (input.verifyMilestone) {
          const check = await this.gateway.generateText({
            tier: 'fast_cheap',
            plane: 'orchestrator',
            traceId: input.traceId,
            runId: run.id,
            system: 'Verify if the summary satisfies the goal. Reply PASS or REJECT: <reason>.',
            prompt: `Goal: ${input.goalPrompt}\nSummary: ${plan.summary}\nObservations: ${observations.join('; ')}`,
            ...(input.signal !== undefined ? { abortSignal: input.signal } : {}),
          });
          if (check.text.trim().toUpperCase().startsWith('REJECT')) {
            observations.push(`Milestone verifier feedback: ${check.text.trim()}`);
            run = this.store.saveRoundCheckpoint(run.id, { currentRound: round });
            continue;
          }
        }

        const done = this.store.transitionRun(run.id, 'completed', {
          currentRound: round,
          checkpointState: { summary: plan.summary, observations },
          reason: 'react_finished',
        });
        return {
          run: done,
          summary: plan.summary,
          roundsExecuted: round,
        };
      }

      const stepKey = `react:${run.id}:r${round}:${plan.capability}`;
      const reservation = this.store.reserveStep({
        runId: run.id,
        stepIndex: round,
        name: plan.capability,
        capability: plan.capability,
        idempotencyKey: stepKey,
      });

      const stepResult = await input.dispatchTool({
        run,
        round,
        capability: plan.capability,
        args: plan.args,
        signal: input.signal,
      });

      this.store.completeStep(reservation.step.id, stepResult);

      if (stepResult.status === 'interrupted') {
        let awaitingApprovalId: string | undefined;
        if (
          stepResult.interrupt?.awaiting === 'approval' &&
          stepResult.interrupt.approval_request &&
          this.approvalGate
        ) {
          const req = stepResult.interrupt.approval_request;
          const created = this.approvalGate.createPendingApproval({
            runId: run.id,
            cardMessageId: `card_${reservation.step.id}`,
            idempotencyKey: `apr_${stepKey}`,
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
          currentRound: round,
          nextStep: plan.capability,
          reason: `react_interrupted:${plan.capability}`,
        });
        return {
          run: paused,
          summary: stepResult.summary,
          roundsExecuted: round,
          ...(awaitingApprovalId !== undefined ? { awaitingApprovalId } : {}),
        };
      }

      if (stepResult.status === 'failed') {
        const errCode = stepResult.error?.code ?? 'ERR_INTERNAL';
        const incident = this.store.recordIncident(
          run.id,
          'react_tool_error',
          `${plan.capability}:${errCode}`,
        );
        observations.push(`Round ${round} ${plan.capability} failed: ${stepResult.error?.message}`);
        if (incident.escalated) {
          return {
            run: this.store.requireRun(run.id),
            summary: `Run escalated after 3 repeated failures on ${plan.capability}`,
            roundsExecuted: round,
          };
        }
      } else {
        observations.push(`Round ${round} ${plan.capability}: ${stepResult.summary}`);
      }

      run = this.store.saveRoundCheckpoint(run.id, {
        currentRound: round,
        checkpointState: { round, observations },
      });
    }

    const escalated = this.store.transitionRun(run.id, 'escalated', {
      currentRound: run.max_rounds,
      reason: 'max_rounds_exceeded',
    });
    return {
      run: escalated,
      summary: `Run escalated after reaching max_rounds=${run.max_rounds}`,
      roundsExecuted: run.max_rounds,
    };
  }
}
