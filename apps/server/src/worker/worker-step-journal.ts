import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ModelMessage } from 'ai';
import {
  appendEventLog,
  getRunningPlanStep,
  listRunPlanSteps,
  withImmediateTx,
} from '../db/index.js';
import { projectModelText } from '../llm/projection.js';
import type { WorkerDeskBridge, WorkerExecutionContext } from './adapter.js';
import type { WorkerToolsSessionState } from './builtin-tools.js';
import { saveLoopState } from './run-state.js';

export function recordCheckpointRow(
  ctx: WorkerExecutionContext,
  runId: string,
  stepIndex: number,
  stateJson: string,
  nextStep: string | null,
): void {
  const nowIso = new Date().toISOString();
  withImmediateTx(ctx.db, () => {
    ctx.db
      .prepare(
        `INSERT INTO run_checkpoints (checkpoint_id, run_id, parent_id, step_index, durability, state_json, next_step, created_at)
         VALUES (?, ?, NULL, ?, 'async', ?, ?, ?)`,
      )
      .run(`chk_${randomUUID().slice(0, 10)}`, runId, stepIndex, stateJson, nextStep, nowIso);
  });
}

export function safeWorkerStepName(raw: string): string {
  return projectModelText(raw, { stripXmlTags: true }).slice(0, 120);
}

export function clipDetailMd(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = projectModelText(raw, { stripXmlTags: true }).trim();
  if (!trimmed) return null;
  return trimmed.length > 4000 ? `${trimmed.slice(0, 3980)}\n\n…(已截断)` : trimmed;
}

export function serializeMeta(meta?: Record<string, unknown>): string | null {
  if (!meta) return null;
  try {
    const raw = JSON.stringify(meta);
    return raw.length > 4000 ? raw.slice(0, 4000) : raw;
  } catch {
    return null;
  }
}

/** Minimal durable context required to record run_steps evidence rows. */
export interface WorkerStepRecordContext {
  readonly db: DatabaseSync;
  readonly workerId?: string | undefined;
  readonly deskBridge?: WorkerDeskBridge | undefined;
}

export function emitRunStepEvent(
  ctx: WorkerStepRecordContext,
  runId: string,
  nowIso: string,
): void {
  appendEventLog(ctx.db, {
    eventType: 'run.updated',
    entityType: 'run',
    entityId: runId,
    payload: { run_id: runId },
    createdAt: nowIso,
  });
}

export function beginWorkerStepRow(
  ctx: WorkerStepRecordContext,
  runId: string,
  stepIndex: number,
  name: string,
  capability: string,
  detailMd?: string,
  meta?: Record<string, unknown>,
  stableKey?: string,
): string {
  const stepId = `step_${randomUUID().slice(0, 10)}`;
  const nowIso = new Date().toISOString();
  let resolvedId = stepId;
  withImmediateTx(ctx.db, () => {
    const planStepId = getRunningPlanStep(ctx.db, runId)?.id ?? null;
    if (stableKey) {
      const existing = ctx.db
        .prepare('SELECT id FROM run_steps WHERE run_id = ? AND idempotency_key = ? LIMIT 1')
        .get(runId, stableKey) as { id: string } | undefined;
      if (existing) {
        resolvedId = existing.id;
        ctx.db
          .prepare(
            `UPDATE run_steps
             SET step_index = ?, name = ?, capability = ?, status = 'running',
                 error_code = NULL, detail_md = ?, meta_json = ?,
                 started_at = ?, finished_at = NULL,
                 plan_step_id = COALESCE(plan_step_id, ?),
                 worker_id = COALESCE(worker_id, ?), tool_name = ?,
                 approval_state = NULL, output_ref = NULL
             WHERE id = ?`,
          )
          .run(
            stepIndex,
            safeWorkerStepName(name),
            capability.slice(0, 80),
            clipDetailMd(detailMd),
            serializeMeta(meta),
            nowIso,
            planStepId,
            ctx.workerId ?? runId,
            capability.slice(0, 80),
            existing.id,
          );
        emitRunStepEvent(ctx, runId, nowIso);
        return;
      }
    }
    ctx.db
      .prepare(
        `INSERT INTO run_steps (
           id, run_id, step_index, name, capability, status, idempotency_key,
           error_code, detail_md, meta_json, started_at, finished_at,
           plan_step_id, worker_id, tool_name
         ) VALUES (?, ?, ?, ?, ?, 'running', ?, NULL, ?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        stepId,
        runId,
        stepIndex,
        safeWorkerStepName(name),
        capability.slice(0, 80),
        stableKey ?? `wk_${runId}_${stepIndex}_${randomUUID().slice(0, 6)}`,
        clipDetailMd(detailMd),
        serializeMeta(meta),
        nowIso,
        planStepId,
        ctx.workerId ?? runId,
        capability.slice(0, 80),
      );
    emitRunStepEvent(ctx, runId, nowIso);
  });
  ctx.deskBridge?.flushEvents();
  return resolvedId;
}

export function finishWorkerStepRow(
  ctx: WorkerStepRecordContext,
  runId: string,
  stepId: string | undefined,
  stepIndex: number,
  name: string,
  capability: string,
  ok: boolean,
  detailMd?: string,
  meta?: Record<string, unknown>,
  toolHash?: string,
): void {
  const nowIso = new Date().toISOString();
  const detailVal = clipDetailMd(detailMd);
  const metaVal = serializeMeta(meta);
  const approvalState =
    typeof meta?.['approval_state'] === 'string' ? meta['approval_state'] : null;
  const outputRef =
    typeof meta?.['output_ref'] === 'string'
      ? meta['output_ref']
      : typeof meta?.['path'] === 'string'
        ? meta['path']
        : null;
  withImmediateTx(ctx.db, () => {
    const planStepId = getRunningPlanStep(ctx.db, runId)?.id ?? null;
    if (stepId) {
      const res = ctx.db
        .prepare(
          `UPDATE run_steps
           SET name = ?, status = ?, error_code = COALESCE(?, error_code),
               detail_md = COALESCE(?, detail_md), meta_json = COALESCE(?, meta_json),
               finished_at = ?,
               plan_step_id = COALESCE(plan_step_id, ?),
               worker_id = COALESCE(worker_id, ?),
               tool_name = COALESCE(tool_name, ?),
               approval_state = COALESCE(?, approval_state),
               output_ref = COALESCE(?, output_ref)
           WHERE id = ?`,
        )
        .run(
          safeWorkerStepName(name),
          ok ? 'succeeded' : 'failed',
          toolHash ?? null,
          detailVal,
          metaVal,
          nowIso,
          planStepId,
          ctx.workerId ?? runId,
          capability.slice(0, 80),
          approvalState,
          outputRef,
          stepId,
        );
      if (Number(res.changes) > 0) {
        emitRunStepEvent(ctx, runId, nowIso);
        return;
      }
    }
    ctx.db
      .prepare(
        `INSERT INTO run_steps (
           id, run_id, step_index, name, capability, status, idempotency_key,
           error_code, detail_md, meta_json, started_at, finished_at,
           plan_step_id, worker_id, tool_name, approval_state, output_ref
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        stepId ?? `step_${randomUUID().slice(0, 10)}`,
        runId,
        stepIndex,
        safeWorkerStepName(name),
        capability.slice(0, 80),
        ok ? 'succeeded' : 'failed',
        `wk_${runId}_${stepIndex}_${randomUUID().slice(0, 6)}`,
        toolHash ?? null,
        detailVal,
        metaVal,
        nowIso,
        nowIso,
        planStepId,
        ctx.workerId ?? runId,
        capability.slice(0, 80),
        approvalState,
        outputRef,
      );
    emitRunStepEvent(ctx, runId, nowIso);
  });
  ctx.deskBridge?.flushEvents();
}

export function recordWorkerStepRow(
  ctx: WorkerStepRecordContext,
  runId: string,
  stepIndex: number,
  name: string,
  capability: string,
  ok: boolean,
  toolHash?: string,
  detailMd?: string,
  meta?: Record<string, unknown>,
): void {
  finishWorkerStepRow(
    ctx,
    runId,
    undefined,
    stepIndex,
    name,
    capability,
    ok,
    detailMd,
    meta,
    toolHash,
  );
}

export function createWorkerStepJournalCallbacks(params: {
  readonly ctx: WorkerExecutionContext;
  readonly runId: string;
  readonly stepIndexRef: { current: number };
  readonly getActiveRound: () => number;
}): Pick<WorkerExecutionContext, 'onStepStart' | 'onStepFinish' | 'onStepProgress'> {
  const { ctx, runId, stepIndexRef, getActiveRound } = params;
  const stepIndices = new Map<string, number>();
  return {
    onStepStart: (step) => {
      const idx = stepIndexRef.current++;
      const id = beginWorkerStepRow(
        ctx,
        runId,
        idx,
        step.name,
        step.capability,
        step.detailMd,
        step.meta,
      );
      stepIndices.set(id, idx);
      return id;
    },
    onStepFinish: (step) => {
      const idx = step.stepId
        ? (stepIndices.get(step.stepId) ?? stepIndexRef.current++)
        : stepIndexRef.current++;
      finishWorkerStepRow(
        ctx,
        runId,
        step.stepId,
        idx,
        step.name,
        step.capability,
        step.ok,
        step.detailMd,
        step.meta,
        step.toolHash,
      );
      saveLoopState(ctx.db, runId, {
        round: getActiveRound(),
        step_index: stepIndexRef.current,
      });
      ctx.onStepProgress?.(step);
    },
    onStepProgress: (step) => {
      recordWorkerStepRow(
        ctx,
        runId,
        stepIndexRef.current,
        step.name,
        step.capability,
        step.ok,
        step.toolHash,
        step.detailMd,
        step.meta,
      );
      stepIndexRef.current += 1;
      ctx.onStepProgress?.(step);
    },
  };
}

export const PURE_READ_CAPABILITIES = new Set([
  'worker.read',
  'worker.read_library',
  'worker.read_skill',
  'worker.glob',
  'worker.grep',
  'worker.web_search',
  'worker.web_fetch',
  'worker.git',
]);

// Generic shell/job commands and plan bookkeeping do NOT count as progress on their own:
// a real build/compile/bundle command mutates workspace files (detected via workspace
// version/fingerprint) or produces deliverables, whereas read-only/network/DNS probes do not.
export const NON_PROGRESS_UNLESS_MUTATED_CAPABILITIES = new Set([
  'worker.shell',
  'worker.shell_job',
  'worker.shell_job_start',
  'worker.shell_job_poll',
  'worker.shell_job_write',
  'worker.shell_job_kill',
  'worker.shell_job_list',
  'worker.plan',
]);

export const CAPABILITY_TO_TOOL_NAME: Record<string, string> = {
  'worker.read': 'read',
  'worker.read_library': 'read_library',
  'worker.read_skill': 'read_skill',
  'worker.glob': 'glob',
  'worker.grep': 'grep',
  'worker.web_search': 'web_search',
  'worker.web_fetch': 'web_fetch',
  'worker.git': 'git',
  'worker.shell': 'shell',
  'worker.shell_job': 'shell_job',
  'worker.shell_job_start': 'shell_job_start',
  'worker.shell_job_poll': 'shell_job_poll',
  'worker.shell_job_write': 'shell_job_write',
  'worker.shell_job_kill': 'shell_job_kill',
  'worker.shell_job_list': 'shell_job_list',
  'worker.plan': 'update_plan',
};

const PURE_READ_TOOL_NAMES = new Set([
  'read',
  'read_library',
  'read_skill',
  'glob',
  'grep',
  'web_search',
  'web_fetch',
  'git',
]);

export interface CapabilityBlockBaseline {
  readonly stepIndex: number;
  readonly workspaceVersion: number;
  readonly workspaceFingerprint: string;
  readonly deliverablesCount: number;
}

export interface WorkerLoopGuardState {
  duplicateStagnantRounds: number;
  discoveryOnlyRounds: number;
  readonly seenReadSignatures: Set<string>;
  emptyRounds: number;
  capabilityBlockedRounds: number;
  lastCapabilityBlockedDetail: string;
  readonly stagnantCapabilities: Set<string>;
  capabilityBlockBaseline: CapabilityBlockBaseline | null;
}

export function createWorkerLoopGuardState(): WorkerLoopGuardState {
  return {
    duplicateStagnantRounds: 0,
    discoveryOnlyRounds: 0,
    seenReadSignatures: new Set<string>(),
    emptyRounds: 0,
    capabilityBlockedRounds: 0,
    lastCapabilityBlockedDetail: '',
    stagnantCapabilities: new Set<string>(),
    capabilityBlockBaseline: null,
  };
}

export function resetWorkerLoopGuardState(guard: WorkerLoopGuardState): void {
  guard.capabilityBlockBaseline = null;
  guard.capabilityBlockedRounds = 0;
  guard.lastCapabilityBlockedDetail = '';
  guard.duplicateStagnantRounds = 0;
  guard.discoveryOnlyRounds = 0;
  guard.seenReadSignatures.clear();
  guard.stagnantCapabilities.clear();
  guard.emptyRounds = 0;
}

export type WorkerRoundProgressOutcome =
  | { readonly kind: 'continue' }
  | { readonly kind: 'break' }
  | {
      readonly kind: 'fail';
      readonly errorCode: string;
      readonly summary: string;
      readonly recordStepName?: string | undefined;
    }
  | {
      readonly kind: 'complete';
      readonly summary: string;
      readonly forceAcceptancePassed: boolean;
    };

/**
 * Detects rounds that made no real progress (repeated reads, non-mutating shell probes,
 * or retrying structurally unavailable capabilities) using observable state changes
 * rather than command keyword blacklists (ADR-0086).
 */
export function evaluateWorkerRoundProgress(params: {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly title: string;
  readonly round: number;
  readonly appMode: boolean;
  readonly roundStartStepIndex: number;
  readonly workspaceVersionBefore: number;
  readonly workspaceVersionAfter: number;
  readonly workspaceFingerprintBefore: string;
  readonly workspaceFingerprintAfter: string;
  readonly deliverablesBefore: number;
  readonly capabilityBlockedEventsBefore: number;
  readonly donePlanIdsBefore: ReadonlySet<string>;
  readonly state: WorkerToolsSessionState;
  readonly guard: WorkerLoopGuardState;
  readonly carried: readonly ModelMessage[] | undefined;
  readonly genText: string;
  readonly hasPendingSteers: () => boolean;
  readonly hasPendingBriefRevision: () => boolean;
}): WorkerRoundProgressOutcome {
  const {
    db,
    runId,
    title,
    round,
    appMode,
    roundStartStepIndex,
    workspaceVersionBefore,
    workspaceVersionAfter,
    workspaceFingerprintBefore,
    workspaceFingerprintAfter,
    deliverablesBefore,
    capabilityBlockedEventsBefore,
    donePlanIdsBefore,
    state,
    guard,
    carried,
    genText,
    hasPendingSteers,
    hasPendingBriefRevision,
  } = params;

  const roundSteps = db
    .prepare(
      `SELECT step_index, capability, status, detail_md, meta_json FROM run_steps
       WHERE run_id = ? AND step_index > ?
       ORDER BY step_index ASC`,
    )
    .all(runId, roundStartStepIndex) as Array<{
    step_index: number;
    capability: string;
    status: string;
    detail_md: string | null;
    meta_json: string | null;
  }>;
  const meaningfulSteps = roundSteps.filter(
    (row) =>
      row.capability !== 'worker.start' &&
      row.capability !== 'worker.complete' &&
      row.capability !== 'worker.steer' &&
      row.capability !== 'worker.brief',
  );
  const workspaceMutated =
    workspaceVersionAfter !== workspaceVersionBefore ||
    workspaceFingerprintAfter !== workspaceFingerprintBefore;
  const deliverablesMutated = state.deliverables.length > deliverablesBefore;
  const planStepsAfter = listRunPlanSteps(db, runId);
  const donePlanStepsAfter = planStepsAfter.filter((step) => step.status === 'done');
  const planStepCompleted = donePlanStepsAfter.some((step) => !donePlanIdsBefore.has(step.id));
  const succeededNonReadSteps = meaningfulSteps.filter(
    (row) =>
      row.status === 'succeeded' &&
      !PURE_READ_CAPABILITIES.has(row.capability) &&
      !NON_PROGRESS_UNLESS_MUTATED_CAPABILITIES.has(row.capability),
  );
  // Browser-unavailable no longer fails the run: verifyInteractiveAppHtml falls back to
  // deterministic offline static validation and smoke_test_html counts as passed, so the
  // worker can publish immediately instead of looping on shell/npm probes or dead-ending.
  const progressedNonReadSteps = succeededNonReadSteps.filter(
    (row) => !(appMode && row.capability === 'worker.browser'),
  );
  const madeSubstantiveProgress =
    state.finishAccepted ||
    deliverablesMutated ||
    workspaceMutated ||
    progressedNonReadSteps.length > 0;
  const madeProgress = madeSubstantiveProgress || planStepCompleted;
  const capabilityBlockedSteps = meaningfulSteps.filter((row) => {
    if (!row.meta_json) return false;
    try {
      const parsed = JSON.parse(row.meta_json) as { capability_blocked?: unknown };
      return parsed.capability_blocked === true;
    } catch {
      return false;
    }
  });
  const roundCapabilityBlockedEvents = state.capabilityBlockedEvents.slice(
    capabilityBlockedEventsBefore,
  );
  const roundHadCapabilityBlock =
    capabilityBlockedSteps.length > 0 || roundCapabilityBlockedEvents.length > 0;
  // Treat a round as ending capability-blocked when a blocked capability occurred and no
  // substantive observable progress happened strictly after the latest capability_blocked
  // baseline (`update_plan` checklist bookkeeping never clears a capability block).
  const blockBaseline = guard.capabilityBlockBaseline;
  const madeProgressAfterBlock = blockBaseline
    ? state.finishAccepted ||
      workspaceVersionAfter !== blockBaseline.workspaceVersion ||
      workspaceFingerprintAfter !== blockBaseline.workspaceFingerprint ||
      state.deliverables.length > blockBaseline.deliverablesCount ||
      progressedNonReadSteps.some((row) => row.step_index > blockBaseline.stepIndex)
    : madeSubstantiveProgress;
  const roundEndedCapabilityBlocked = roundHadCapabilityBlock && !madeProgressAfterBlock;
  if (roundEndedCapabilityBlocked) {
    guard.capabilityBlockedRounds += 1;
    guard.lastCapabilityBlockedDetail =
      roundCapabilityBlockedEvents[roundCapabilityBlockedEvents.length - 1]?.detail.trim() ||
      capabilityBlockedSteps[capabilityBlockedSteps.length - 1]?.detail_md?.trim() ||
      guard.lastCapabilityBlockedDetail;
    if (guard.capabilityBlockedRounds >= 2) {
      const blockedSummary =
        guard.lastCapabilityBlockedDetail ||
        `「${title}」所需的环境能力当前未启用，无法继续自动完成。`;
      return {
        kind: 'fail',
        errorCode: 'ERR_WORKER_CAPABILITY_BLOCKED',
        summary: blockedSummary,
        recordStepName: '所需环境能力未启用',
      };
    }
  } else if (madeSubstantiveProgress) {
    guard.capabilityBlockedRounds = 0;
    guard.lastCapabilityBlockedDetail = '';
  }
  const hadToolActivity =
    meaningfulSteps.length > 0 ||
    roundCapabilityBlockedEvents.length > 0 ||
    madeSubstantiveProgress;
  const endedWithProse =
    Boolean(genText.trim()) &&
    (!Array.isArray(carried) ||
      carried.length === 0 ||
      carried[carried.length - 1]?.role === 'assistant');
  if (
    guard.capabilityBlockedRounds > 0 &&
    (!madeSubstantiveProgress || roundEndedCapabilityBlocked) &&
    !state.finishAccepted &&
    endedWithProse &&
    !hasPendingSteers() &&
    !hasPendingBriefRevision()
  ) {
    const honestBlocker = genText.trim() || guard.lastCapabilityBlockedDetail;
    return {
      kind: 'fail',
      errorCode: 'ERR_WORKER_CAPABILITY_BLOCKED',
      summary: honestBlocker,
    };
  }
  if (
    !hadToolActivity &&
    !state.finishAccepted &&
    !hasPendingSteers() &&
    !hasPendingBriefRevision()
  ) {
    guard.emptyRounds += 1;
    if (guard.emptyRounds >= 2) {
      if (appMode) {
        // Let the app completion gate report the precise invalid/unpublished error.
        return { kind: 'break' };
      }
      const noToolSummary = `我在「${title}」里连续两轮没有真正调用工具推进，先停在这里以免空转。`;
      return {
        kind: 'fail',
        errorCode: 'ERR_WORKER_NO_TOOL_PROGRESS',
        summary: noToolSummary,
        recordStepName: '执行没有调用工具',
      };
    }
  } else if (hadToolActivity || hasPendingSteers() || hasPendingBriefRevision()) {
    guard.emptyRounds = 0;
  }
  const roundReadSignatures: string[] = [];
  if (Array.isArray(carried)) {
    for (const msg of carried) {
      if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
      for (const part of msg.content) {
        if (
          part &&
          typeof part === 'object' &&
          'type' in part &&
          part.type === 'tool-call' &&
          'toolName' in part &&
          typeof part.toolName === 'string' &&
          PURE_READ_TOOL_NAMES.has(part.toolName)
        ) {
          const rawArgs =
            'input' in part
              ? part.input
              : 'args' in part
                ? (part as { args?: unknown }).args
                : undefined;
          let argsKey = '';
          try {
            argsKey = JSON.stringify(rawArgs ?? null);
          } catch {
            argsKey = String(rawArgs ?? '');
          }
          roundReadSignatures.push(`${part.toolName}:${argsKey}`);
        }
      }
    }
  }
  let newDistinctReads = 0;
  for (const sig of roundReadSignatures) {
    if (!guard.seenReadSignatures.has(sig)) {
      guard.seenReadSignatures.add(sig);
      newDistinctReads += 1;
    }
  }
  if (meaningfulSteps.length > 0 && !madeProgress && !roundHadCapabilityBlock) {
    const onlyReadOrProbe = meaningfulSteps.every(
      (row) =>
        PURE_READ_CAPABILITIES.has(row.capability) ||
        NON_PROGRESS_UNLESS_MUTATED_CAPABILITIES.has(row.capability),
    );
    const duplicateCallsInRound = roundReadSignatures.length - newDistinctReads;
    const hasNewDiscovery =
      onlyReadOrProbe &&
      newDistinctReads > 0 &&
      duplicateCallsInRound < newDistinctReads &&
      meaningfulSteps.some((row) => PURE_READ_CAPABILITIES.has(row.capability));
    if (hasNewDiscovery) {
      guard.discoveryOnlyRounds += 1;
      guard.duplicateStagnantRounds = 0;
    } else {
      guard.duplicateStagnantRounds += 1;
      guard.discoveryOnlyRounds += 1;
    }
    for (const row of meaningfulSteps) {
      if (
        row.status === 'succeeded' &&
        (PURE_READ_CAPABILITIES.has(row.capability) ||
          NON_PROGRESS_UNLESS_MUTATED_CAPABILITIES.has(row.capability))
      ) {
        guard.stagnantCapabilities.add(row.capability);
      }
    }
  } else if (madeProgress) {
    guard.duplicateStagnantRounds = 0;
    guard.discoveryOnlyRounds = 0;
    guard.seenReadSignatures.clear();
    guard.stagnantCapabilities.clear();
  }
  if (guard.duplicateStagnantRounds >= 3 || guard.discoveryOnlyRounds >= 8) {
    const hasNonMutatingProbes = [...guard.stagnantCapabilities].some((cap) =>
      NON_PROGRESS_UNLESS_MUTATED_CAPABILITIES.has(cap),
    );
    const stuckSummary = hasNonMutatingProbes
      ? `我反复执行了未产生实际改动的探测或读取操作，却没有继续推进「${title}」，先停在这里以免继续空转。`
      : `我反复读取已有内容，却没有继续推进「${title}」，先停在这里以免继续空转。`;
    return {
      kind: 'fail',
      errorCode: 'ERR_WORKER_STAGNANT',
      summary: stuckSummary,
      recordStepName: hasNonMutatingProbes ? '执行陷入无进展探测' : '执行陷入重复读取',
    };
  }

  // If no steers arrived and model produced final natural text without calling finish,
  // exit cleanly after prompting once unless finish is still needed. Interactive app
  // tasks always require an explicit accepted finish with a verified published app.
  if (
    !appMode &&
    !hasPendingSteers() &&
    round >= 1 &&
    endedWithProse &&
    guard.capabilityBlockedRounds === 0 &&
    !hasPendingBriefRevision()
  ) {
    return {
      kind: 'complete',
      summary: genText.trim(),
      forceAcceptancePassed: state.deliverables.length > 0,
    };
  }

  return { kind: 'continue' };
}
