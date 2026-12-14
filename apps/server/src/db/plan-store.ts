import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { appendEventLog, withImmediateTx } from './tx.js';

export type PlanStepStatus = 'pending' | 'running' | 'done' | 'failed' | 'blocked' | 'skipped';

export interface RunPlanStepRow {
  readonly id: string;
  readonly run_id: string;
  readonly worker_id: string | null;
  readonly parent_step_id: string | null;
  readonly seq: number;
  readonly title: string;
  readonly summary: string | null;
  readonly status: PlanStepStatus;
  readonly acceptance_criterion: string | null;
  readonly evidence_json: string;
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly updated_at: string;
}

export interface PlanStepProposal {
  readonly title: string;
  readonly summary?: string | undefined;
  readonly acceptance_criterion?: string | undefined;
}

export interface WorkerPlanUpdateInput {
  readonly steps?: readonly PlanStepProposal[] | undefined;
  readonly advance_to?: string | undefined;
  readonly complete_current?: boolean | undefined;
}

export interface WorkerPlanUpdateResult {
  readonly ok: true;
  readonly plan_version: number;
  readonly steps: readonly RunPlanStepRow[];
}

export function listRunPlanSteps(db: DatabaseSync, runId: string): RunPlanStepRow[] {
  return db
    .prepare('SELECT * FROM run_plan_steps WHERE run_id = ? ORDER BY seq ASC, rowid ASC')
    .all(runId) as unknown as RunPlanStepRow[];
}

export function getRunningPlanStep(db: DatabaseSync, runId: string): RunPlanStepRow | null {
  const row = db
    .prepare(
      "SELECT * FROM run_plan_steps WHERE run_id = ? AND status = 'running' ORDER BY seq ASC LIMIT 1",
    )
    .get(runId) as RunPlanStepRow | undefined;
  return row ?? null;
}

function resolvePlanTarget(
  steps: readonly RunPlanStepRow[],
  reference: string,
): RunPlanStepRow | null {
  const trimmed = reference.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const index = Number.parseInt(trimmed, 10) - 1;
    return steps[index] ?? null;
  }
  const byId = steps.find((s) => s.id === trimmed);
  if (byId) return byId;
  const exactTitle = steps.find((s) => s.title === trimmed);
  if (exactTitle) return exactTitle;
  const lower = trimmed.toLowerCase();
  const partial = steps.filter(
    (s) => s.title.toLowerCase().includes(lower) || lower.includes(s.title.toLowerCase()),
  );
  return partial.length === 1 ? (partial[0] ?? null) : null;
}

function sanitizeSteps(steps: readonly PlanStepProposal[]): PlanStepProposal[] {
  if (steps.length === 0) {
    throw new Error('Plan must contain at least one step');
  }
  if (steps.length > 20) {
    throw new Error('Plan may contain at most 20 steps');
  }
  return steps.map((step) => {
    const title = step.title.trim().slice(0, 120);
    if (!title) throw new Error('Plan step title must not be empty');
    return {
      title,
      ...(step.summary?.trim() ? { summary: step.summary.trim().slice(0, 1000) } : {}),
      ...(step.acceptance_criterion?.trim()
        ? { acceptance_criterion: step.acceptance_criterion.trim().slice(0, 500) }
        : {}),
    };
  });
}

/**
 * Applies a `update_plan` proposal from a worker. The model may propose step titles and
 * move the current pointer; it never sets arbitrary terminal statuses. Orchestrator-owned
 * transitions are done here so every status change is auditable and consistent.
 */
export function applyWorkerPlanUpdate(
  db: DatabaseSync,
  params: {
    readonly runId: string;
    readonly input: WorkerPlanUpdateInput;
    readonly workerId?: string | undefined;
    readonly workerLabel?: string | undefined;
    readonly nowIso?: string | undefined;
  },
): WorkerPlanUpdateResult {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const runRow = db
    .prepare('SELECT id, plan_version, worker_id, worker_label FROM runs WHERE id = ?')
    .get(params.runId) as
    | {
        id: string;
        plan_version: number;
        worker_id: string | null;
        worker_label: string | null;
      }
    | undefined;
  if (!runRow) throw new Error(`Run "${params.runId}" not found`);

  return withImmediateTx(db, () => {
    let version = runRow.plan_version;
    const existingBefore = listRunPlanSteps(db, params.runId);
    if (params.input.steps !== undefined) {
      if (existingBefore.length > 0) {
        throw new Error(
          'A plan already exists for this run; keep the checklist and use complete_current/advance_to instead of replacing steps',
        );
      }
      if (params.input.complete_current || params.input.advance_to !== undefined) {
        throw new Error('Create the plan first; then advance one step at a time');
      }
      version += 1;
      const steps = sanitizeSteps(params.input.steps);
      const insert = db.prepare(
        `INSERT INTO run_plan_steps (
           id, run_id, worker_id, parent_step_id, seq, title, summary, status,
           acceptance_criterion, evidence_json, started_at, finished_at, updated_at
         ) VALUES (?, ?, ?, NULL, ?, ?, ?, 'pending', ?, '[]', NULL, NULL, ?)`,
      );
      const workerId = params.workerId ?? runRow.worker_id ?? params.runId;
      steps.forEach((step, index) => {
        insert.run(
          `ps_${randomUUID().slice(0, 12)}`,
          params.runId,
          workerId,
          index,
          step.title,
          step.summary ?? null,
          step.acceptance_criterion ?? null,
          nowIso,
        );
      });
      db.prepare(
        `UPDATE runs
         SET plan_version = ?,
             worker_id = COALESCE(worker_id, ?),
             worker_label = COALESCE(worker_label, ?),
             updated_at = ?
         WHERE id = ?`,
      ).run(version, params.workerId ?? null, params.workerLabel ?? null, nowIso, params.runId);
    } else if (existingBefore.length === 0) {
      throw new Error('No plan exists yet; pass steps[] before advancing');
    }

    let steps = listRunPlanSteps(db, params.runId);
    const current = steps.find((s) => s.status === 'running');
    const markDone = db.prepare(
      `UPDATE run_plan_steps
       SET status = 'done', finished_at = ?, updated_at = ?
       WHERE id = ? AND status IN ('running', 'blocked')`,
    );
    const markRunning = db.prepare(
      `UPDATE run_plan_steps
       SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
       WHERE id = ? AND status = 'pending'`,
    );

    if (params.input.steps !== undefined) {
      // A fresh plan starts on its first step immediately.
      const first = steps[0];
      if (first && first.status === 'pending') {
        markRunning.run(nowIso, nowIso, first.id);
        steps = listRunPlanSteps(db, params.runId);
      }
    }

    if (params.input.complete_current && current) {
      markDone.run(nowIso, nowIso, current.id);
      steps = listRunPlanSteps(db, params.runId);
    }

    if (params.input.advance_to !== undefined) {
      const target = resolvePlanTarget(steps, params.input.advance_to);
      if (!target) {
        throw new Error(`Plan step "${params.input.advance_to}" was not found or is ambiguous`);
      }
      if (target.status === 'failed' || target.status === 'done') {
        throw new Error(`Plan step "${target.title}" is already ${target.status}`);
      }
      if (target.status !== 'running') {
        let firstOpen = steps.find(
          (s) => s.status === 'pending' || s.status === 'running' || s.status === 'blocked',
        );
        if (
          firstOpen &&
          firstOpen.id !== target.id &&
          firstOpen.status === 'running' &&
          target.seq === firstOpen.seq + 1
        ) {
          // Advancing directly to the next step implies the running step is finished.
          markDone.run(nowIso, nowIso, firstOpen.id);
          steps = listRunPlanSteps(db, params.runId);
          firstOpen = steps.find(
            (s) => s.status === 'pending' || s.status === 'running' || s.status === 'blocked',
          );
        }
        if (!firstOpen || firstOpen.id !== target.id) {
          throw new Error(
            `Advance in order: finish "${firstOpen?.title ?? 'the current step'}" before moving to "${target.title}"`,
          );
        }
        if (target.status === 'pending') {
          markRunning.run(nowIso, nowIso, target.id);
        } else if (target.status === 'blocked') {
          db.prepare(
            "UPDATE run_plan_steps SET status = 'running', updated_at = ? WHERE id = ?",
          ).run(nowIso, target.id);
        }
        steps = listRunPlanSteps(db, params.runId);
      }
    }

    db.prepare('UPDATE runs SET updated_at = ? WHERE id = ?').run(nowIso, params.runId);
    appendEventLog(db, {
      eventType: 'run.updated',
      entityType: 'run',
      entityId: params.runId,
      payload: {
        run_id: params.runId,
        plan_version: version,
        plan_steps: steps.length,
      },
      createdAt: nowIso,
    });

    return { ok: true, plan_version: version, steps };
  });
}

/**
 * Orchestrator terminal transition helper that assumes the caller already holds
 * `BEGIN IMMEDIATE` (e.g. `RunStore.transitionRun`). The run outcome decides final plan
 * statuses so the checklist can never stay "running" after a run settles.
 */
export function finalizeRunPlanInTx(
  db: DatabaseSync,
  runId: string,
  outcome: 'completed' | 'failed' | 'escalated' | 'cancelled',
  nowIso = new Date().toISOString(),
): void {
  const steps = listRunPlanSteps(db, runId);
  if (steps.length === 0) return;
  const runningStatus: PlanStepStatus =
    outcome === 'failed' || outcome === 'escalated'
      ? 'failed'
      : outcome === 'cancelled'
        ? 'skipped'
        : 'done';
  db.prepare(
    `UPDATE run_plan_steps
     SET status = ?, finished_at = COALESCE(finished_at, ?), updated_at = ?
     WHERE run_id = ? AND status IN ('running', 'blocked')`,
  ).run(runningStatus, nowIso, nowIso, runId);
  db.prepare(
    `UPDATE run_plan_steps
     SET status = 'skipped', finished_at = COALESCE(finished_at, ?), updated_at = ?
     WHERE run_id = ? AND status = 'pending'`,
  ).run(nowIso, nowIso, runId);
}

/**
 * Acceptance reopen: keep the original checklist and reopen its last completed step so
 * the retry continues the same plan instead of proposing a replacement checklist.
 */
export function reopenLastPlanStepForAcceptance(
  db: DatabaseSync,
  runId: string,
  nowIso = new Date().toISOString(),
): void {
  withImmediateTx(db, () => {
    const steps = listRunPlanSteps(db, runId);
    const lastDone = [...steps].reverse().find((s) => s.status === 'done');
    if (!lastDone) return;
    db.prepare(
      `UPDATE run_plan_steps
       SET status = 'running', finished_at = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(nowIso, lastDone.id);
    appendEventLog(db, {
      eventType: 'run.updated',
      entityType: 'run',
      entityId: runId,
      payload: { run_id: runId, plan_reopened_step: lastDone.id },
      createdAt: nowIso,
    });
  });
}

export function finalizeRunPlan(
  db: DatabaseSync,
  runId: string,
  outcome: 'completed' | 'failed' | 'escalated' | 'cancelled',
  nowIso = new Date().toISOString(),
): void {
  withImmediateTx(db, () => {
    finalizeRunPlanInTx(db, runId, outcome, nowIso);
    appendEventLog(db, {
      eventType: 'run.updated',
      entityType: 'run',
      entityId: runId,
      payload: { run_id: runId, plan_finalized: outcome },
      createdAt: nowIso,
    });
  });
}
