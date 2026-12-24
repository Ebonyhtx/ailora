import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { appendEventLog, withImmediateTx } from './tx.js';

export type PlanStepStatus = 'pending' | 'running' | 'done' | 'failed' | 'blocked' | 'skipped';

const PLAN_STEP_STATUSES: ReadonlySet<string> = new Set<PlanStepStatus>([
  'pending',
  'running',
  'done',
  'failed',
  'blocked',
  'skipped',
]);

export const MAX_PLAN_STEPS = 100;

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
  readonly depends_on_json?: string | undefined;
  readonly owner_run_id?: string | null | undefined;
  readonly artifact_refs_json?: string | undefined;
  readonly parallel_group?: string | null | undefined;
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly updated_at: string;
}

export interface PlanStepProposal {
  readonly id?: string | undefined;
  readonly title: string;
  readonly summary?: string | undefined;
  readonly acceptance_criterion?: string | undefined;
  readonly depends_on?: readonly string[] | undefined;
  readonly owner_run_id?: string | undefined;
  readonly artifact_refs?: readonly string[] | undefined;
  readonly parallel_group?: string | null | undefined;
  readonly status?: PlanStepStatus | undefined;
}

export interface PlanStepAddition {
  readonly title: string;
  readonly summary?: string | undefined;
  readonly acceptance_criterion?: string | undefined;
  readonly depends_on?: readonly string[] | undefined;
  readonly owner_run_id?: string | undefined;
  readonly artifact_refs?: readonly string[] | undefined;
  readonly parallel_group?: string | null | undefined;
  /** Optional step id, 1-based index, or unique title to insert directly after. */
  readonly after?: string | undefined;
}

export interface PlanStepPatch {
  /** Step id, 1-based index, or unique title. */
  readonly step: string;
  readonly title?: string | undefined;
  readonly summary?: string | undefined;
  readonly acceptance_criterion?: string | undefined;
  readonly depends_on?: readonly string[] | undefined;
  readonly owner_run_id?: string | undefined;
  readonly artifact_refs?: readonly string[] | undefined;
  readonly parallel_group?: string | null | undefined;
  readonly status?: PlanStepStatus | undefined;
}

export interface WorkerPlanUpdateInput {
  /**
   * Full ordered checklist (create or revise). Existing steps are matched by `id` or exact
   * title so their status and evidence link survive; unreferenced steps are removed.
   * Each step may also carry an explicit status.
   */
  readonly steps?: readonly PlanStepProposal[] | undefined;
  /** Incrementally append / insert steps without resending the whole plan. */
  readonly add_steps?: readonly PlanStepAddition[] | undefined;
  /** Patch step text or status in place. */
  readonly update_steps?: readonly PlanStepPatch[] | undefined;
  /** Remove steps by id, 1-based index, or unique title. */
  readonly remove_steps?: readonly string[] | undefined;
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
  aliases?: Readonly<Record<string, string>>,
): RunPlanStepRow | null {
  const trimmed = reference.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const index = Number.parseInt(trimmed, 10) - 1;
    return steps[index] ?? null;
  }
  const byId = steps.find((s) => s.id === trimmed);
  if (byId) return byId;
  const aliasId = aliases?.[trimmed];
  if (aliasId) {
    const byAlias = steps.find((s) => s.id === aliasId);
    if (byAlias) return byAlias;
  }
  const exactTitle = steps.find((s) => s.title === trimmed);
  if (exactTitle) return exactTitle;
  const lower = trimmed.toLowerCase();
  const partial = steps.filter(
    (s) => s.title.toLowerCase().includes(lower) || lower.includes(s.title.toLowerCase()),
  );
  return partial.length === 1 ? (partial[0] ?? null) : null;
}

function sanitizeStepTitle(value: string): string {
  const title = value.trim().slice(0, 160);
  if (!title) throw new Error('Plan step title must not be empty');
  return title;
}

function sanitizeSummary(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const summary = value.trim().slice(0, 1000);
  return summary ? summary : undefined;
}

function sanitizeCriterion(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const criterion = value.trim().slice(0, 500);
  return criterion ? criterion : undefined;
}

function sanitizeRefList(
  value: readonly string[] | undefined,
  maxItems: number,
): string[] | undefined {
  if (value === undefined) return undefined;
  return [...new Set(value.map((item) => String(item).trim().slice(0, 120)).filter(Boolean))].slice(
    0,
    maxItems,
  );
}

function sanitizeParallelGroup(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const clean = value.trim().slice(0, 80);
  return clean ? clean : null;
}

function sanitizeOwnerRunId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const clean = value.trim().slice(0, 80);
  return clean ? clean : undefined;
}

function assertPlanStepStatus(value: unknown): PlanStepStatus {
  if (typeof value !== 'string' || !PLAN_STEP_STATUSES.has(value)) {
    throw new Error(`Invalid plan step status "${String(value)}"`);
  }
  return value as PlanStepStatus;
}

function sanitizeSteps(steps: readonly PlanStepProposal[]): PlanStepProposal[] {
  if (steps.length === 0) {
    throw new Error('Plan must contain at least one step');
  }
  if (steps.length > MAX_PLAN_STEPS) {
    throw new Error(`Plan may contain at most ${MAX_PLAN_STEPS} steps`);
  }
  const sanitized = steps.map((step) => {
    const title = sanitizeStepTitle(step.title);
    const summary = sanitizeSummary(step.summary);
    const acceptanceCriterion = sanitizeCriterion(step.acceptance_criterion);
    const status = step.status !== undefined ? assertPlanStepStatus(step.status) : undefined;
    const dependsOn = sanitizeRefList(step.depends_on, 20);
    const ownerRunId = sanitizeOwnerRunId(step.owner_run_id);
    const artifactRefs = sanitizeRefList(step.artifact_refs, 30);
    const parallelGroup = sanitizeParallelGroup(step.parallel_group);
    return {
      ...(step.id?.trim() ? { id: step.id.trim() } : {}),
      title,
      ...(summary !== undefined ? { summary } : {}),
      ...(acceptanceCriterion !== undefined ? { acceptance_criterion: acceptanceCriterion } : {}),
      ...(dependsOn !== undefined ? { depends_on: dependsOn } : {}),
      ...(ownerRunId !== undefined ? { owner_run_id: ownerRunId } : {}),
      ...(artifactRefs !== undefined ? { artifact_refs: artifactRefs } : {}),
      ...(parallelGroup !== undefined ? { parallel_group: parallelGroup } : {}),
      ...(status !== undefined ? { status } : {}),
    };
  });
  // Models sometimes mark parallel work items as simultaneously running; keep the first active
  // step and normalize extras to pending instead of failing the whole update and wasting a round.
  let hasRunning = false;
  return sanitized.map((step) => {
    if (step.status !== 'running') return step;
    if (hasRunning) return { ...step, status: 'pending' as const };
    hasRunning = true;
    return step;
  });
}

/**
 * Applies a `update_plan` proposal from a worker. A plan is a living checklist: workers
 * can revise the full list, add / patch / remove steps, reopen finished work, and move
 * the active pointer as reality changes (including long-horizon projects up to 100 steps).
 * Status/timestamp writes stay centralized here so every transition is auditable.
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
    const workerId = params.workerId ?? runRow.worker_id ?? params.runId;
    const existingBefore = listRunPlanSteps(db, params.runId);
    const ALIAS_CONTEXT_KEY = 'plan_step_aliases_v1';
    let aliases: Record<string, string> = {};
    try {
      const aliasRow = db
        .prepare('SELECT value_json FROM run_context WHERE run_id = ? AND key = ?')
        .get(params.runId, ALIAS_CONTEXT_KEY) as { value_json: string } | undefined;
      if (aliasRow) {
        const parsed = JSON.parse(aliasRow.value_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof value === 'string' && key.trim() && value.trim()) aliases[key] = value;
          }
        }
      }
    } catch {
      aliases = {};
    }
    const aliasMap = aliases;
    const rememberAlias = (requested: string | undefined, actual: string): void => {
      const clean = requested?.trim();
      if (clean && clean !== actual) aliasMap[clean] = actual;
    };
    const persistAliases = (): void => {
      const liveIds = new Set(listRunPlanSteps(db, params.runId).map((step) => step.id));
      for (const [key, target] of Object.entries(aliasMap)) {
        if (!liveIds.has(target)) delete aliasMap[key];
      }
      if (Object.keys(aliasMap).length === 0) {
        db.prepare('DELETE FROM run_context WHERE run_id = ? AND key = ?').run(
          params.runId,
          ALIAS_CONTEXT_KEY,
        );
        return;
      }
      db.prepare(
        `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(run_id, key) DO UPDATE SET
           value_json = excluded.value_json, updated_at = excluded.updated_at`,
      ).run(params.runId, ALIAS_CONTEXT_KEY, JSON.stringify(aliasMap), nowIso);
    };

    const insertStep = (
      id: string,
      seq: number,
      proposal: {
        readonly title: string;
        readonly summary?: string | undefined;
        readonly acceptance_criterion?: string | undefined;
        readonly depends_on?: readonly string[] | undefined;
        readonly owner_run_id?: string | undefined;
        readonly artifact_refs?: readonly string[] | undefined;
        readonly parallel_group?: string | null | undefined;
        readonly status?: PlanStepStatus | undefined;
      },
    ): void => {
      const status = proposal.status ?? 'pending';
      const startedAt = status === 'pending' ? null : nowIso;
      const finishedAt =
        status === 'done' || status === 'failed' || status === 'skipped' ? nowIso : null;
      db.prepare(
        `INSERT INTO run_plan_steps (
           id, run_id, worker_id, parent_step_id, seq, title, summary, status,
           acceptance_criterion, evidence_json, depends_on_json, owner_run_id,
           artifact_refs_json, parallel_group, started_at, finished_at, updated_at
         ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        params.runId,
        workerId,
        seq,
        proposal.title,
        proposal.summary ?? null,
        status,
        proposal.acceptance_criterion ?? null,
        JSON.stringify(proposal.depends_on ?? []),
        proposal.owner_run_id ?? null,
        JSON.stringify(proposal.artifact_refs ?? []),
        proposal.parallel_group ?? null,
        startedAt,
        finishedAt,
        nowIso,
      );
    };

    const allocateStepId = (requested?: string | undefined): string => {
      const clean = requested?.trim();
      if (clean) {
        const existing = db.prepare('SELECT 1 FROM run_plan_steps WHERE id = ?').get(clean);
        if (!existing) return clean;
      }
      let generated = `ps_${randomUUID().slice(0, 12)}`;
      while (db.prepare('SELECT 1 FROM run_plan_steps WHERE id = ?').get(generated)) {
        generated = `ps_${randomUUID().slice(0, 12)}`;
      }
      return generated;
    };

    const reorderSteps = (orderedIds: readonly string[]): void => {
      const updateSeq = db.prepare(
        'UPDATE run_plan_steps SET seq = ?, updated_at = ? WHERE id = ? AND run_id = ?',
      );
      orderedIds.forEach((id, index) => {
        updateSeq.run(index, nowIso, id, params.runId);
      });
    };

    const setStepStatus = (stepId: string, status: PlanStepStatus): void => {
      if (status === 'running') {
        // Only one active step at a time; switching focus closes the previously running
        // step as done instead of silently leaving two active pointers.
        db.prepare(
          `UPDATE run_plan_steps
           SET status = 'done', finished_at = COALESCE(finished_at, ?), updated_at = ?
           WHERE run_id = ? AND status = 'running' AND id <> ?`,
        ).run(nowIso, nowIso, params.runId, stepId);
        db.prepare(
          `UPDATE run_plan_steps
           SET status = 'running', started_at = COALESCE(started_at, ?),
               finished_at = NULL, updated_at = ?
           WHERE id = ? AND run_id = ?`,
        ).run(nowIso, nowIso, stepId, params.runId);
        return;
      }
      if (status === 'done' || status === 'failed') {
        db.prepare(
          `UPDATE run_plan_steps
           SET status = ?, started_at = COALESCE(started_at, ?),
               finished_at = COALESCE(finished_at, ?), updated_at = ?
           WHERE id = ? AND run_id = ?`,
        ).run(status, nowIso, nowIso, nowIso, stepId, params.runId);
        return;
      }
      if (status === 'skipped') {
        db.prepare(
          `UPDATE run_plan_steps
           SET status = 'skipped', finished_at = COALESCE(finished_at, ?), updated_at = ?
           WHERE id = ? AND run_id = ?`,
        ).run(nowIso, nowIso, stepId, params.runId);
        return;
      }
      if (status === 'blocked') {
        db.prepare(
          `UPDATE run_plan_steps
           SET status = 'blocked', started_at = COALESCE(started_at, ?),
               finished_at = NULL, updated_at = ?
           WHERE id = ? AND run_id = ?`,
        ).run(nowIso, nowIso, stepId, params.runId);
        return;
      }
      db.prepare(
        `UPDATE run_plan_steps
         SET status = 'pending', started_at = NULL, finished_at = NULL, updated_at = ?
         WHERE id = ? AND run_id = ?`,
      ).run(nowIso, stepId, params.runId);
    };

    if (params.input.steps !== undefined) {
      const proposals = sanitizeSteps(params.input.steps);
      if (existingBefore.length === 0) {
        const usedTitles = new Set<string>();
        proposals.forEach((proposal, index) => {
          // Row ids are globally unique across runs: a model reusing "s1"/"step-1" in a new
          // run must not collide with an older run's plan or waste repair rounds.
          const id = allocateStepId(proposal.id);
          rememberAlias(proposal.id, id);
          if (usedTitles.has(proposal.title)) {
            throw new Error(`Duplicate plan step title "${proposal.title}"`);
          }
          usedTitles.add(proposal.title);
          insertStep(id, index, {
            ...proposal,
            ...(proposal.depends_on
              ? { depends_on: proposal.depends_on.map((ref) => aliasMap[ref] ?? ref) }
              : {}),
          });
        });
        version += 1;
        // A fresh plan starts on its first step unless an explicit running step was supplied.
        if (!proposals.some((step) => step.status === 'running')) {
          const first = listRunPlanSteps(db, params.runId)[0];
          if (first && first.status === 'pending') {
            db.prepare(
              `UPDATE run_plan_steps
               SET status = 'running', started_at = ?, updated_at = ?
               WHERE id = ? AND run_id = ?`,
            ).run(nowIso, nowIso, first.id, params.runId);
          }
        }
      } else {
        const existingById = new Map(existingBefore.map((step) => [step.id, step]));
        const matchedIds = new Set<string>();
        const usedTitles = new Set<string>();
        const seenRequestedIds = new Set<string>();
        const resolved: Array<{
          readonly id: string;
          readonly existing: RunPlanStepRow | undefined;
          readonly proposal: PlanStepProposal;
        }> = [];
        for (const proposal of proposals) {
          let existing: RunPlanStepRow | undefined;
          if (proposal.id) {
            if (seenRequestedIds.has(proposal.id)) {
              throw new Error(`Plan step id "${proposal.id}" is listed more than once`);
            }
            seenRequestedIds.add(proposal.id);
            existing = existingById.get(proposal.id);
            if (!existing && aliasMap[proposal.id]) {
              existing = existingById.get(aliasMap[proposal.id]!);
            }
            if (!existing) {
              // A fresh plan may have remapped colliding model ids (s1 -> ps_*); match the
              // caller's stale id by its unchanged title instead of burning another round.
              const sameTitle = existingBefore.filter(
                (step) => !matchedIds.has(step.id) && step.title === proposal.title,
              );
              if (sameTitle.length === 1) {
                existing = sameTitle[0]!;
              } else if (sameTitle.length > 1) {
                throw new Error(
                  `Multiple existing steps are titled "${proposal.title}"; pass explicit step ids`,
                );
              } else {
                throw new Error(`Plan step id "${proposal.id}" does not exist in this run`);
              }
            }
            if (matchedIds.has(existing.id)) {
              throw new Error(`Plan step id "${proposal.id}" is listed more than once`);
            }
            matchedIds.add(existing.id);
            rememberAlias(proposal.id, existing.id);
          } else {
            const sameTitle = existingBefore.filter(
              (step) => !matchedIds.has(step.id) && step.title === proposal.title,
            );
            if (sameTitle.length === 1) {
              existing = sameTitle[0]!;
              matchedIds.add(existing.id);
            } else if (sameTitle.length > 1) {
              throw new Error(
                `Multiple existing steps are titled "${proposal.title}"; pass explicit step ids`,
              );
            }
          }
          const titleKey = existing?.id ?? proposal.title;
          if (usedTitles.has(titleKey)) {
            throw new Error(`Duplicate plan step title "${proposal.title}"`);
          }
          usedTitles.add(titleKey);
          resolved.push({
            id: existing?.id ?? allocateStepId(),
            existing,
            proposal,
          });
        }

        // Unreferenced steps are removed from the visible checklist; evidence rows stay in
        // run_steps as historical ledger entries.
        for (const old of existingBefore) {
          if (!matchedIds.has(old.id)) {
            db.prepare('DELETE FROM run_plan_steps WHERE id = ? AND run_id = ?').run(
              old.id,
              params.runId,
            );
          }
        }

        const orderedIds: string[] = [];
        for (const item of resolved) {
          const { id, existing, proposal } = item;
          if (existing) {
            db.prepare(
              `UPDATE run_plan_steps
               SET seq = ?, title = ?,
                   summary = CASE WHEN ? THEN ? ELSE summary END,
                   acceptance_criterion = CASE WHEN ? THEN ? ELSE acceptance_criterion END,
                   depends_on_json = CASE WHEN ? THEN ? ELSE depends_on_json END,
                   owner_run_id = CASE WHEN ? THEN ? ELSE owner_run_id END,
                   artifact_refs_json = CASE WHEN ? THEN ? ELSE artifact_refs_json END,
                   parallel_group = CASE WHEN ? THEN ? ELSE parallel_group END,
                   updated_at = ?
               WHERE id = ? AND run_id = ?`,
            ).run(
              orderedIds.length,
              proposal.title,
              proposal.summary !== undefined ? 1 : 0,
              proposal.summary ?? null,
              proposal.acceptance_criterion !== undefined ? 1 : 0,
              proposal.acceptance_criterion ?? null,
              proposal.depends_on !== undefined ? 1 : 0,
              JSON.stringify(proposal.depends_on ?? []),
              proposal.owner_run_id !== undefined ? 1 : 0,
              proposal.owner_run_id ?? null,
              proposal.artifact_refs !== undefined ? 1 : 0,
              JSON.stringify(proposal.artifact_refs ?? []),
              proposal.parallel_group !== undefined ? 1 : 0,
              proposal.parallel_group ?? null,
              nowIso,
              id,
              params.runId,
            );
            if (proposal.status !== undefined) {
              setStepStatus(id, proposal.status);
            }
          } else {
            insertStep(id, orderedIds.length, {
              ...proposal,
              ...(proposal.depends_on
                ? { depends_on: proposal.depends_on.map((ref) => aliasMap[ref] ?? ref) }
                : {}),
            });
          }
          orderedIds.push(id);
        }
        reorderSteps(orderedIds);
        version += 1;
      }
    } else if (existingBefore.length === 0) {
      if (params.input.add_steps === undefined) {
        throw new Error('No plan exists yet; pass steps[] or add_steps[] first');
      }
    }

    if (params.input.add_steps !== undefined) {
      const additions = params.input.add_steps.map((step) => ({
        title: sanitizeStepTitle(step.title),
        ...(sanitizeSummary(step.summary) !== undefined
          ? { summary: sanitizeSummary(step.summary) }
          : {}),
        ...(sanitizeCriterion(step.acceptance_criterion) !== undefined
          ? { acceptance_criterion: sanitizeCriterion(step.acceptance_criterion) }
          : {}),
        ...(step.depends_on !== undefined
          ? { depends_on: sanitizeRefList(step.depends_on, 20) ?? [] }
          : {}),
        ...(sanitizeOwnerRunId(step.owner_run_id) !== undefined
          ? { owner_run_id: sanitizeOwnerRunId(step.owner_run_id) }
          : {}),
        ...(step.artifact_refs !== undefined
          ? { artifact_refs: sanitizeRefList(step.artifact_refs, 30) ?? [] }
          : {}),
        ...(step.parallel_group !== undefined
          ? { parallel_group: sanitizeParallelGroup(step.parallel_group) ?? null }
          : {}),
        ...(step.after !== undefined ? { after: step.after } : {}),
      }));
      let current = listRunPlanSteps(db, params.runId);
      if (current.length === 0 && additions.length > 0) {
        additions.forEach((step, index) => {
          insertStep(allocateStepId(), index, step);
        });
        const first = listRunPlanSteps(db, params.runId)[0];
        if (first) {
          db.prepare(
            `UPDATE run_plan_steps SET status = 'running', started_at = ?, updated_at = ?
             WHERE id = ? AND run_id = ?`,
          ).run(nowIso, nowIso, first.id, params.runId);
        }
        version += 1;
      } else {
        const orderedIds = current.map((step) => step.id);
        for (const addition of additions) {
          if (orderedIds.length >= MAX_PLAN_STEPS) {
            throw new Error(`Plan may contain at most ${MAX_PLAN_STEPS} steps`);
          }
          let insertAt = orderedIds.length;
          if (addition.after !== undefined) {
            current = listRunPlanSteps(db, params.runId);
            const target = resolvePlanTarget(current, addition.after, aliasMap);
            if (!target) {
              throw new Error(`Plan step "${addition.after}" was not found or is ambiguous`);
            }
            const targetIndex = orderedIds.indexOf(target.id);
            if (targetIndex >= 0) insertAt = targetIndex + 1;
          }
          const id = allocateStepId();
          insertStep(id, orderedIds.length, addition);
          orderedIds.splice(insertAt, 0, id);
          reorderSteps(orderedIds);
        }
        version += 1;
      }
    }

    if (params.input.update_steps !== undefined) {
      if (listRunPlanSteps(db, params.runId).length === 0) {
        throw new Error('No plan exists yet; pass steps[] or add_steps[] first');
      }
      for (const patch of params.input.update_steps) {
        const current = listRunPlanSteps(db, params.runId);
        const target = resolvePlanTarget(current, patch.step, aliasMap);
        if (!target) {
          throw new Error(`Plan step "${patch.step}" was not found or is ambiguous`);
        }
        const nextTitle = patch.title !== undefined ? sanitizeStepTitle(patch.title) : target.title;
        const summary = sanitizeSummary(patch.summary);
        const criterion = sanitizeCriterion(patch.acceptance_criterion);
        db.prepare(
          `UPDATE run_plan_steps
           SET title = ?,
               summary = CASE WHEN ? THEN ? ELSE summary END,
               acceptance_criterion = CASE WHEN ? THEN ? ELSE acceptance_criterion END,
               depends_on_json = CASE WHEN ? THEN ? ELSE depends_on_json END,
               owner_run_id = CASE WHEN ? THEN ? ELSE owner_run_id END,
               artifact_refs_json = CASE WHEN ? THEN ? ELSE artifact_refs_json END,
               parallel_group = CASE WHEN ? THEN ? ELSE parallel_group END,
               updated_at = ?
           WHERE id = ? AND run_id = ?`,
        ).run(
          nextTitle,
          patch.summary !== undefined ? 1 : 0,
          summary ?? null,
          patch.acceptance_criterion !== undefined ? 1 : 0,
          criterion ?? null,
          patch.depends_on !== undefined ? 1 : 0,
          JSON.stringify(sanitizeRefList(patch.depends_on, 20) ?? []),
          patch.owner_run_id !== undefined ? 1 : 0,
          sanitizeOwnerRunId(patch.owner_run_id) ?? null,
          patch.artifact_refs !== undefined ? 1 : 0,
          JSON.stringify(sanitizeRefList(patch.artifact_refs, 30) ?? []),
          patch.parallel_group !== undefined ? 1 : 0,
          sanitizeParallelGroup(patch.parallel_group) ?? null,
          nowIso,
          target.id,
          params.runId,
        );
        if (patch.status !== undefined) {
          setStepStatus(target.id, assertPlanStepStatus(patch.status));
        }
      }
      version += 1;
    }

    if (params.input.remove_steps !== undefined) {
      if (listRunPlanSteps(db, params.runId).length === 0) {
        throw new Error('No plan exists yet; pass steps[] or add_steps[] first');
      }
      const removed = new Set<string>();
      for (const ref of params.input.remove_steps) {
        const current = listRunPlanSteps(db, params.runId).filter((s) => !removed.has(s.id));
        const target = resolvePlanTarget(current, ref, aliasMap);
        if (!target) {
          throw new Error(`Plan step "${ref}" was not found or is ambiguous`);
        }
        removed.add(target.id);
      }
      const remaining = listRunPlanSteps(db, params.runId).filter((s) => !removed.has(s.id));
      if (remaining.length === 0) {
        throw new Error('Plan must keep at least one step; revise steps[] instead of removing all');
      }
      for (const id of removed) {
        db.prepare('DELETE FROM run_plan_steps WHERE id = ? AND run_id = ?').run(id, params.runId);
      }
      reorderSteps(remaining.map((step) => step.id));
      version += 1;
    }

    let steps = listRunPlanSteps(db, params.runId);
    if (params.input.complete_current) {
      const current = steps.find((s) => s.status === 'running');
      if (current) {
        setStepStatus(current.id, 'done');
        steps = listRunPlanSteps(db, params.runId);
      }
    }

    if (params.input.advance_to !== undefined) {
      const target = resolvePlanTarget(steps, params.input.advance_to, aliasMap);
      if (!target) {
        throw new Error(`Plan step "${params.input.advance_to}" was not found or is ambiguous`);
      }
      if (target.status !== 'running') {
        setStepStatus(target.id, 'running');
        steps = listRunPlanSteps(db, params.runId);
        version += 1;
      }
    }

    if (steps.length === 0) {
      throw new Error('Plan must contain at least one step');
    }

    // If an initial plan was created via add_steps, or a plan was revised, ensure one
    // active pointer exists whenever a not-yet-finished plan has pending work.
    if (
      existingBefore.length === 0 &&
      !steps.some((s) => s.status === 'running') &&
      !steps.some((s) => s.status === 'done' || s.status === 'failed')
    ) {
      const firstPending = steps.find((s) => s.status === 'pending');
      if (firstPending) {
        setStepStatus(firstPending.id, 'running');
        steps = listRunPlanSteps(db, params.runId);
      }
    }

    persistAliases();
    db.prepare(
      `UPDATE runs
       SET plan_version = ?,
           worker_id = COALESCE(worker_id, ?),
           worker_label = COALESCE(worker_label, ?),
           updated_at = ?
       WHERE id = ?`,
    ).run(version, params.workerId ?? null, params.workerLabel ?? null, nowIso, params.runId);
    appendEventLog(db, {
      eventType: 'run.updated',
      entityType: 'run',
      entityId: params.runId,
      payload: {
        run_id: params.runId,
        plan_version: version,
        plan_steps: steps.length,
        plan_active_step_id: steps.find((s) => s.status === 'running')?.id ?? null,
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
 * Acceptance reopen: reopen the last completed step while keeping any revised checklist
 * and evidence links intact so the retry continues from real progress.
 */
export function reopenLastPlanStepForAcceptance(
  db: DatabaseSync,
  runId: string,
  nowIso = new Date().toISOString(),
): void {
  withImmediateTx(db, () => {
    // ADR-0086: terminal runs (e.g. failed/cancelled/escalated/completed/interrupted)
    // must never have their plan steps reopened back to `running`.
    const runRow = db.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as
      { status: string } | undefined;
    if (
      !runRow ||
      runRow.status === 'failed' ||
      runRow.status === 'cancelled' ||
      runRow.status === 'escalated' ||
      runRow.status === 'completed' ||
      runRow.status === 'interrupted'
    ) {
      return;
    }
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
