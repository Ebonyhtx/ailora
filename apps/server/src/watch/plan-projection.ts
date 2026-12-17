import type { DatabaseSync } from 'node:sqlite';
import { WORKER_ADAPTER_LABELS, type WorkerAdapterKind } from '@ailora/protocol';

/**
 * Read-only WATCH projection (`apps/server/src/watch/`): projects Run plan steps and
 * evidence into the View Model consumed by Footprint UI and `inspect_worker`.
 * It never mutates runs, providers, or prompts. Old runs without plan steps yield
 * `has_plan: false` so the UI can fall back to the raw execution record.
 */

export type ProjectedPlanStatus = 'pending' | 'running' | 'done' | 'failed' | 'blocked' | 'skipped';

export interface ProjectedEvidence {
  readonly id: string;
  readonly step_index: number;
  readonly name: string;
  readonly capability: string;
  readonly tool_name: string | null;
  readonly status: string;
  readonly detail_md: string | null;
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly worker_id: string | null;
  readonly worker_label: string | null;
  readonly approval_state: string | null;
  readonly output_ref: string | null;
}

export interface ProjectedPlanStep {
  readonly id: string;
  readonly seq: number;
  readonly title: string;
  readonly summary: string | null;
  readonly status: ProjectedPlanStatus;
  readonly raw_status: string;
  readonly acceptance_criterion: string | null;
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly updated_at: string;
  readonly worker_id: string | null;
  readonly evidence: readonly ProjectedEvidence[];
}

export interface ProjectedWorker {
  readonly id: string;
  readonly label: string;
  readonly role: string;
  readonly run_id: string;
  readonly status: string;
  readonly title: string;
}

export interface ProjectedPlanSummary {
  readonly total: number;
  readonly done: number;
  readonly running: number;
  readonly failed: number;
  readonly blocked: number;
  readonly skipped: number;
  readonly pending: number;
  readonly current_step_id: string | null;
  readonly current_step_title: string | null;
  readonly percent: number;
}

export interface ProjectedChildRun {
  readonly run_id: string;
  readonly title: string;
  readonly status: string;
  readonly worker: ProjectedWorker;
  readonly plan: ProjectedPlanSummary;
  readonly has_plan: boolean;
  readonly steps: readonly ProjectedPlanStep[];
  readonly evidence: readonly ProjectedEvidence[];
}

export interface RunFootprintProjection {
  readonly run_id: string;
  readonly status: string;
  readonly has_plan: boolean;
  readonly plan_version: number;
  readonly acceptance_status: string;
  readonly worker: ProjectedWorker;
  readonly plan: ProjectedPlanSummary;
  readonly steps: readonly ProjectedPlanStep[];
  readonly workers: readonly ProjectedWorker[];
  readonly child_runs: readonly ProjectedChildRun[];
  readonly legacy_steps: readonly ProjectedEvidence[];
}

interface RunProjectionRow {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly worker_id: string | null;
  readonly worker_label: string | null;
  readonly worker_role: string | null;
  readonly worker_adapter: string | null;
  readonly plan_version: number | null;
  readonly acceptance_status: string | null;
  readonly parent_run_id: string | null;
}

interface PlanStepRow {
  readonly id: string;
  readonly run_id: string;
  readonly worker_id: string | null;
  readonly seq: number;
  readonly title: string;
  readonly summary: string | null;
  readonly status: string;
  readonly acceptance_criterion: string | null;
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly updated_at: string;
}

interface EvidenceRow {
  readonly id: string;
  readonly run_id: string;
  readonly step_index: number;
  readonly name: string;
  readonly capability: string;
  readonly tool_name: string | null;
  readonly status: string;
  readonly detail_md: string | null;
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly plan_step_id: string | null;
  readonly worker_id: string | null;
  readonly approval_state: string | null;
  readonly output_ref: string | null;
}

function adapterLabel(adapter: string | null): string {
  if (adapter && adapter in WORKER_ADAPTER_LABELS) {
    return WORKER_ADAPTER_LABELS[adapter as WorkerAdapterKind];
  }
  return 'Ailora';
}

function projectWorker(row: RunProjectionRow): ProjectedWorker {
  return {
    id: row.worker_id ?? row.id,
    label: row.worker_label ?? adapterLabel(row.worker_adapter),
    role: row.worker_role ?? (row.parent_run_id ? 'subagent' : 'lead'),
    run_id: row.id,
    status: row.status,
    title: row.title,
  };
}

function getRunRow(db: DatabaseSync, runId: string): RunProjectionRow | null {
  const row = db
    .prepare(
      `SELECT id, title, status, worker_id, worker_label, worker_role, worker_adapter,
              plan_version, acceptance_status, parent_run_id
       FROM runs WHERE id = ?`,
    )
    .get(runId) as RunProjectionRow | undefined;
  return row ?? null;
}

const INTERNAL_EVIDENCE_CAPABILITIES = new Set([
  'worker.start',
  'worker.complete',
  'worker.finish',
]);

function normalizeResultReference(raw: string): string {
  let normalized = raw.trim().replace(/\\/g, '/');
  if (normalized.toLowerCase().startsWith('worker_source_path:')) {
    normalized = normalized.slice('worker_source_path:'.length);
  }
  const segments: string[] = [];
  for (const segment of normalized.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.join('/').toLowerCase();
}

/**
 * Path-aware counterpart of the worker deliverable rule: only a workspace-root
 * `RESULT.md` or the task-root `tasks/<runId>/RESULT.md` is internal bookkeeping.
 * Legitimate nested deliverables such as `notes/result.md` or `笔记/result.md` stay visible.
 */
function isInternalResultReference(raw: string, runId?: string | null): boolean {
  const normalized = normalizeResultReference(raw);
  if (!normalized) return false;
  if (normalized === 'result.md') return true;
  if (runId) {
    return normalized === normalizeResultReference(`tasks/${runId}/result.md`);
  }
  return /^tasks\/[^/]+\/result\.md$/.test(normalized);
}

function isPathChar(char: string): boolean {
  return /[\p{L}\p{N}_.-]/u.test(char);
}

function isInternalResultMentionAt(
  normalizedRaw: string,
  matchStart: number,
  matchEnd: number,
  runId?: string | null,
): boolean {
  const nextChar = normalizedRaw[matchEnd] ?? '';
  if (nextChar && isPathChar(nextChar)) return false;
  const prevChar = matchStart > 0 ? (normalizedRaw[matchStart - 1] ?? '') : '';
  if (prevChar === '/') {
    let tokenStart = matchStart - 2;
    while (tokenStart >= 0 && !/\s/.test(normalizedRaw[tokenStart] ?? '')) tokenStart -= 1;
    const rawPrefix = normalizedRaw
      .slice(tokenStart + 1, matchStart - 1)
      .replace(/^[^\p{L}\p{N}_.-]+|[^\p{L}\p{N}_.-]+$/gu, '');
    const prefix = normalizeResultReference(rawPrefix);
    if (!prefix) return true;
    if (runId) return prefix === normalizeResultReference(`tasks/${runId}`);
    return /^tasks\/[^/]+$/.test(prefix);
  }
  if (prevChar && isPathChar(prevChar)) return false;
  return true;
}

function mentionsInternalResult(raw: string, runId?: string | null): boolean {
  const normalizedRaw = raw.replace(/\\/g, '/');
  if (isInternalResultReference(normalizedRaw, runId)) return true;
  for (const match of normalizedRaw.matchAll(/result\.md/gi)) {
    const index = match.index ?? 0;
    if (isInternalResultMentionAt(normalizedRaw, index, index + match[0].length, runId)) {
      return true;
    }
  }
  return false;
}

/**
 * Server-side footprint whitelist: only user-readable evidence is exposed to the UI.
 * Raw internal bookkeeping steps and root/task-root RESULT.md references stay private;
 * nested deliverables named `result.md` remain visible.
 */
export function isProjectableRunStep(
  row: {
    readonly name: string;
    readonly capability: string;
    readonly output_ref?: string | null | undefined;
  },
  runId?: string | null,
): boolean {
  if (INTERNAL_EVIDENCE_CAPABILITIES.has(row.capability)) return false;
  if (row.output_ref && isInternalResultReference(row.output_ref, runId)) return false;
  if (mentionsInternalResult(row.name, runId)) return false;
  return true;
}

function dedupeEvidenceRows(rows: readonly EvidenceRow[]): EvidenceRow[] {
  const chosen = new Map<string, EvidenceRow>();
  for (const row of rows) {
    const key = `${row.plan_step_id ?? ''}::${row.step_index}::${row.capability}`;
    const prev = chosen.get(key);
    if (!prev || String(row.started_at ?? '').localeCompare(String(prev.started_at ?? '')) >= 0) {
      chosen.set(key, row);
    }
  }
  return [...chosen.values()].sort(
    (a, b) =>
      a.step_index - b.step_index ||
      String(a.started_at ?? '').localeCompare(String(b.started_at ?? '')),
  );
}

function listEvidence(db: DatabaseSync, runId: string, label: string | null): ProjectedEvidence[] {
  const rows = db
    .prepare(
      `SELECT id, run_id, step_index, name, capability, tool_name, status, detail_md,
              started_at, finished_at, plan_step_id, worker_id, approval_state, output_ref
       FROM run_steps WHERE run_id = ? ORDER BY step_index ASC, started_at ASC`,
    )
    .all(runId) as unknown as EvidenceRow[];
  return dedupeEvidenceRows(rows)
    .filter((row) => isProjectableRunStep(row, runId))
    .map((row) => ({
      id: row.id,
      step_index: row.step_index,
      name: row.name,
      capability: row.capability,
      tool_name: row.tool_name ?? row.capability,
      status: row.status,
      detail_md: row.detail_md,
      started_at: row.started_at,
      finished_at: row.finished_at,
      worker_id: row.worker_id ?? null,
      worker_label: label,
      approval_state: row.approval_state,
      output_ref: row.output_ref,
    }));
}

function projectPlan(
  db: DatabaseSync,
  runRow: RunProjectionRow,
  workerLabel: string | null,
): {
  readonly steps: ProjectedPlanStep[];
  readonly rawSteps: PlanStepRow[];
} {
  const rawSteps = db
    .prepare('SELECT * FROM run_plan_steps WHERE run_id = ? ORDER BY seq ASC, rowid ASC')
    .all(runRow.id) as unknown as PlanStepRow[];
  if (rawSteps.length === 0) return { steps: [], rawSteps };

  const byPlanStep = new Map<string, ProjectedEvidence[]>();
  const evidenceStmt = db.prepare(
    `SELECT id, run_id, step_index, name, capability, tool_name, status, detail_md,
              started_at, finished_at, plan_step_id, worker_id, approval_state, output_ref
       FROM run_steps WHERE run_id = ? AND plan_step_id = ? ORDER BY step_index ASC`,
  );
  for (const step of rawSteps) {
    const rows = evidenceStmt.all(runRow.id, step.id) as unknown as EvidenceRow[];
    byPlanStep.set(
      step.id,
      dedupeEvidenceRows(rows)
        .filter((row) => isProjectableRunStep(row, runRow.id))
        .map((row) => ({
          id: row.id,
          step_index: row.step_index,
          name: row.name,
          capability: row.capability,
          tool_name: row.tool_name ?? row.capability,
          status: row.status,
          detail_md: row.detail_md,
          started_at: row.started_at,
          finished_at: row.finished_at,
          worker_id: row.worker_id,
          worker_label: workerLabel,
          approval_state: row.approval_state,
          output_ref: row.output_ref,
        })),
    );
  }
  const steps = rawSteps.map((step) => {
    let status = step.status as ProjectedPlanStatus;
    if (
      (runRow.status === 'awaiting_approval' || runRow.status === 'awaiting_user') &&
      status === 'running'
    ) {
      status = 'blocked';
    }
    return {
      id: step.id,
      seq: step.seq,
      title: step.title,
      summary: step.summary,
      status,
      raw_status: step.status,
      acceptance_criterion: step.acceptance_criterion,
      started_at: step.started_at,
      finished_at: step.finished_at,
      updated_at: step.updated_at,
      worker_id: step.worker_id,
      evidence: byPlanStep.get(step.id) ?? [],
    };
  });
  return { steps, rawSteps };
}

function summarizePlan(steps: readonly ProjectedPlanStep[]): ProjectedPlanSummary {
  let done = 0;
  let running = 0;
  let failed = 0;
  let blocked = 0;
  let skipped = 0;
  let pending = 0;
  for (const s of steps) {
    if (s.status === 'done') done += 1;
    else if (s.status === 'running') running += 1;
    else if (s.status === 'failed') failed += 1;
    else if (s.status === 'blocked') blocked += 1;
    else if (s.status === 'skipped') skipped += 1;
    else pending += 1;
  }
  const current =
    steps.find((s) => s.status === 'running') ??
    steps.find((s) => s.status === 'blocked') ??
    steps.find((s) => s.status === 'pending') ??
    null;
  const total = steps.length;
  return {
    total,
    done,
    running,
    failed,
    blocked,
    skipped,
    pending,
    current_step_id: current?.id ?? null,
    current_step_title: current?.title ?? null,
    percent: total === 0 ? 0 : Math.round((done / total) * 100),
  };
}

export function projectRunFootprint(
  db: DatabaseSync,
  runId: string,
): RunFootprintProjection | null {
  const runRow = getRunRow(db, runId);
  if (!runRow) return null;
  const worker = projectWorker(runRow);
  const { steps } = projectPlan(db, runRow, worker.label);
  const legacySteps = listEvidence(db, runRow.id, worker.label);

  const childRows = db
    .prepare(
      `SELECT id, title, status, worker_id, worker_label, worker_role, worker_adapter,
              plan_version, acceptance_status, parent_run_id
       FROM runs WHERE parent_run_id = ? AND agent_role <> 'verifier'
       ORDER BY created_at ASC`,
    )
    .all(runRow.id) as unknown as RunProjectionRow[];

  const childRuns: ProjectedChildRun[] = childRows.map((child) => {
    const childWorker = projectWorker(child);
    const childPlan = projectPlan(db, child, childWorker.label);
    return {
      run_id: child.id,
      title: child.title,
      status: child.status,
      worker: childWorker,
      plan: summarizePlan(childPlan.steps),
      has_plan: childPlan.steps.length > 0,
      steps: childPlan.steps,
      evidence: listEvidence(db, child.id, childWorker.label),
    };
  });

  const workers: ProjectedWorker[] = [
    worker,
    ...childRuns.map((c) => c.worker).filter((w) => w.id !== worker.id),
  ];

  return {
    run_id: runRow.id,
    status: runRow.status,
    has_plan: steps.length > 0,
    plan_version: runRow.plan_version ?? 0,
    acceptance_status: runRow.acceptance_status ?? 'unknown',
    worker,
    plan: summarizePlan(steps),
    steps,
    workers,
    child_runs: childRuns,
    legacy_steps: legacySteps,
  };
}

export function projectRunPlanSummary(
  db: DatabaseSync,
  runId: string,
): {
  readonly has_plan: boolean;
  readonly plan: ProjectedPlanSummary;
  readonly current_step_title: string | null;
} {
  const runRow = getRunRow(db, runId);
  if (!runRow) {
    return {
      has_plan: false,
      plan: summarizePlan([]),
      current_step_title: null,
    };
  }
  const { steps } = projectPlan(db, runRow, null);
  const plan = summarizePlan(steps);
  return { has_plan: steps.length > 0, plan, current_step_title: plan.current_step_title };
}
