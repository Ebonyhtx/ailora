import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  AiloraError,
  RECOVERABLE_RUN_STATUSES,
  RunRecoveryStateSchema,
  VerificationBriefSchema,
  type RunRecoveryReason,
  type RunRecoveryState,
  type RunStatus,
  type SpawnRunCommand,
} from '@ailora/protocol';
import {
  resolveSafeDataPath,
  seedWorkspaceFromPriorRun,
  type SeedWorkspaceResult,
} from '../config/workspace-fs.js';
import {
  appendAuditLog,
  appendEventLog,
  withImmediateTx,
  withImmediateTxIfNeeded,
} from '../db/index.js';
import { cancelPendingCheckpointsForRun, CheckpointStore } from '../approval/index.js';
import type { RunRow, RunStore } from './checkpointer.js';
import { enqueueSteer } from './signal-bus.js';
import { hasActiveSandboxJobsForRun } from '../worker/sandbox-jobs.js';

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    return {};
  }
}

function parseJsonArray(raw: string | null | undefined): unknown[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseRunRecoveryState(raw: string | null | undefined): RunRecoveryState {
  const parsed = parseJsonObject(raw);
  const result = RunRecoveryStateSchema.safeParse(parsed);
  return result.success ? result.data : {};
}

function buildRecoveryState(
  previousRaw: string | null | undefined,
  patch: RunRecoveryState,
): RunRecoveryState {
  return { ...parseRunRecoveryState(previousRaw), ...patch };
}

/** ADR-0047: legacy coordinator runs are preserved read-only and cannot be resumed/redone. */
function rejectRetiredCoordinatorRun(run: RunRow, action: 'resume' | 'redo'): void {
  if (run.agent_role !== 'coordinator') return;
  throw new AiloraError(
    'ERR_CONFLICT',
    `Run "${run.id}" used the retired coordinator role and is read-only; ${action} is not available. Start a new task instead.`,
    { details: { reason: 'legacy_role_retired', run_id: run.id } },
  );
}

/** ADR-0040/0047: standalone recovery/redo applies strictly to `worker` runs; verifiers are pipeline-owned. */
function rejectNonWorkerRecoveryRun(run: RunRow, action: 'resume' | 'redo'): void {
  rejectRetiredCoordinatorRun(run, action);
  if (run.agent_role === 'worker') return;
  throw new AiloraError(
    'ERR_CONFLICT',
    `Verifier run "${run.id}" cannot be ${action === 'redo' ? 'redone' : 'resumed'} directly`,
    { details: { reason: 'verifier_role_not_recoverable', run_id: run.id } },
  );
}

export interface StartupRecoveryRunSummary {
  readonly runId: string;
  readonly previousStatus: RunStatus;
  readonly reason: RunRecoveryReason;
  readonly legacyProtocol: boolean;
}

export interface StartupRecoveryReport {
  readonly interruptedRuns: number;
  readonly legacyRuns: number;
  readonly interruptedSteps: number;
  readonly failedStreams: number;
  readonly closedBrowserSessions: number;
  readonly runs: readonly StartupRecoveryRunSummary[];
}

/**
 * ADR-0041 / Phase 5 startup recovery:
 * Immediately sweeps every unfinished Run to `interrupted` (state, artifacts and handoffs are
 * preserved read-only; legacy-protocol runs are classified explicitly), marks in-flight steps
 * interrupted, fails orphaned streaming rows, closes non-closed browser sessions, and never
 * auto-resumes or calls a model. Idempotent: a second call is a no-op for runs already
 * `interrupted`.
 */
export function runStartupRecovery(input: {
  readonly db: DatabaseSync;
  readonly nowIso?: string | undefined;
}): StartupRecoveryReport {
  const nowIso = input.nowIso ?? new Date().toISOString();
  return withImmediateTx(input.db, () => {
    const rows = input.db
      .prepare(
        `SELECT id, status, route_mapping_version, route_rule_id, recovery_state_json
         FROM runs
         WHERE status IN ('queued', 'running', 'awaiting_approval', 'awaiting_user', 'paused')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all() as Array<{
      id: string;
      status: RunStatus;
      route_mapping_version: string | null;
      route_rule_id: string | null;
      recovery_state_json: string | null;
    }>;

    const summaries: StartupRecoveryRunSummary[] = [];
    const interruptedIds: string[] = [];
    for (const row of rows) {
      if (!RECOVERABLE_RUN_STATUSES.has(row.status)) continue;
      const legacyProtocol =
        !row.route_mapping_version || row.route_mapping_version.trim().length === 0;
      const reason: RunRecoveryReason = legacyProtocol ? 'legacy_upgrade' : 'startup_restart';
      const recoveryState = buildRecoveryState(row.recovery_state_json, {
        previous_status: row.status,
        reason,
        legacy_protocol: legacyProtocol,
        interrupted_at: nowIso,
      });
      const updated = input.db
        .prepare(
          `UPDATE runs
           SET status = 'interrupted', lease_owner = NULL, lease_expires_at = NULL,
               completed_at = NULL, updated_at = ?, recovery_state_json = ?
           WHERE id = ? AND status = ?`,
        )
        .run(nowIso, JSON.stringify(recoveryState), row.id, row.status);
      if (updated.changes === 0) continue;

      interruptedIds.push(row.id);
      summaries.push({
        runId: row.id,
        previousStatus: row.status,
        reason,
        legacyProtocol,
      });

      appendEventLog(input.db, {
        eventType: 'run.updated',
        entityType: 'run',
        entityId: row.id,
        payload: {
          run_id: row.id,
          status: 'interrupted',
          previous_status: row.status,
          reason,
          legacy_protocol: legacyProtocol,
        },
        createdAt: nowIso,
      });
      appendAuditLog(input.db, {
        actor: 'system:recovery',
        plane: 'orchestrator',
        action: 'run.interrupted',
        targetRef: row.id,
        metadata: {
          previous_status: row.status,
          reason,
          legacy_protocol: legacyProtocol,
        },
        timestamp: nowIso,
      });
    }

    let interruptedSteps = 0;
    for (const runId of interruptedIds) {
      const changed = input.db
        .prepare(
          `UPDATE run_steps
           SET status = 'interrupted', finished_at = ?, error_code = COALESCE(error_code, 'ERR_RUN_INTERRUPTED')
           WHERE run_id = ? AND status = 'running'`,
        )
        .run(nowIso, runId);
      interruptedSteps += Number(changed.changes ?? 0);
    }

    const failedStreams = Number(
      input.db
        .prepare(
          `UPDATE active_streams
           SET status = 'failed', error_code = COALESCE(error_code, 'ERR_SERVER_RESTART'), updated_at = ?
           WHERE status = 'streaming'`,
        )
        .run(nowIso).changes ?? 0,
    );

    const closedBrowserSessions = Number(
      input.db
        .prepare(
          `UPDATE browser_sessions
           SET state = 'closed', pause_reason = NULL, ended_at = ?, end_reason = 'restart', updated_at = ?
           WHERE state != 'closed'`,
        )
        .run(nowIso, nowIso).changes ?? 0,
    );

    return {
      interruptedRuns: summaries.length,
      legacyRuns: summaries.filter((summary) => summary.legacyProtocol).length,
      interruptedSteps,
      failedStreams,
      closedBrowserSessions,
      runs: summaries,
    };
  });
}

const redoInProgress = new Set<string>();

function redoInProgressError(runId: string): AiloraError {
  return new AiloraError('ERR_CONFLICT', `Run "${runId}" is being redone and cannot be resumed`, {
    details: { reason: 'redo_in_progress', run_id: runId },
  });
}

function collectInterruptedDescendantIds(db: DatabaseSync, parentRunId: string): string[] {
  const rows = db
    .prepare(
      `WITH RECURSIVE run_tree(id) AS (
         SELECT id FROM runs WHERE parent_run_id = ?
         UNION ALL
         SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
       )
       SELECT r.id FROM runs r JOIN run_tree t ON r.id = t.id
       WHERE r.status = 'interrupted'
       ORDER BY r.created_at ASC, r.rowid ASC`,
    )
    .all(parentRunId) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

function latestCheckpointState(store: RunStore, runId: string): Record<string, unknown> {
  const state = store.getLatestCheckpoint<Record<string, unknown>>(runId)?.state;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return {};
  return state;
}

function enqueueResumeSteerIfNeeded(input: {
  readonly db: DatabaseSync;
  readonly runId: string;
  readonly threadId: string;
  readonly instruction: string;
  readonly nowIso: string;
  readonly via?: 'recovery_resume' | 'paused_resume' | undefined;
}): void {
  const instruction = input.instruction.trim();
  if (!instruction) return;
  enqueueSteer(input.db, {
    runId: input.runId,
    threadId: input.threadId,
    instruction,
    via: input.via ?? 'recovery_resume',
    nowIso: input.nowIso,
  });
}

/**
 * Resumes an `interrupted` Run in place: preserves the existing state/artifacts/handoffs,
 * merges recovery metadata (`resumed_at`, optional `resume_instruction`), writes a resume
 * checkpoint that retains the prior checkpoint state (intent/criteria/input_refs/session),
 * queues an optional steer signal, and cascades the same resume to interrupted descendants
 * in one atomic `BEGIN IMMEDIATE` transaction so a legacy parent chain never splits mid-resume.
 */
export function resumeInterruptedRun(input: {
  readonly db: DatabaseSync;
  readonly store: RunStore;
  readonly runId: string;
  readonly instruction?: string | undefined;
  readonly nowIso?: string | undefined;
}): RunRow {
  if (redoInProgress.has(input.runId)) throw redoInProgressError(input.runId);
  const nowIso = input.nowIso ?? new Date().toISOString();
  return withImmediateTx(input.db, () => {
    const run = input.store.requireRun(input.runId);
    rejectNonWorkerRecoveryRun(run, 'resume');
    if (run.status !== 'interrupted') {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Run "${run.id}" is ${run.status} and cannot be resumed from interruption`,
      );
    }
    if (new CheckpointStore(input.db).hasPendingForRun(run.id)) {
      throw new AiloraError(
        'ERR_CONFLICT',
        'Run is waiting for a human checkpoint decision; decide the checkpoint instead of resuming directly.',
        { details: { reason: 'pending_checkpoint', run_id: run.id } },
      );
    }
    const instruction = input.instruction?.trim();
    const recoveryState = buildRecoveryState(run.recovery_state_json, {
      resumed_at: nowIso,
      ...(instruction ? { resume_instruction: instruction.slice(0, 4000) } : {}),
    });
    const leaseExpiresAt = new Date(Date.parse(nowIso) + 120_000).toISOString();
    const resumed = input.store.transitionRun(run.id, 'running', {
      reason: 'user_resumed_interrupted',
      leaseOwner: 'resume_pending',
      leaseExpiresAt,
      recoveryState: { ...recoveryState },
      checkpointState: {
        ...latestCheckpointState(input.store, run.id),
        resumed_from_interrupted: true,
        ...(instruction ? { resume_instruction: instruction.slice(0, 4000) } : {}),
      },
      nextStep: 'resume_worker',
      nowIso,
    });
    enqueueResumeSteerIfNeeded({
      db: input.db,
      runId: run.id,
      threadId: run.thread_id,
      instruction: instruction ?? '',
      nowIso,
    });
    for (const childId of collectInterruptedDescendantIds(input.db, run.id)) {
      const child = input.store.getRunById(childId);
      if (!child || child.status !== 'interrupted') continue;
      input.store.transitionRun(child.id, 'running', {
        reason: 'parent_resumed_interrupted',
        leaseOwner: 'resume_pending',
        leaseExpiresAt,
        recoveryState: buildRecoveryState(child.recovery_state_json, { resumed_at: nowIso }),
        checkpointState: {
          ...latestCheckpointState(input.store, child.id),
          resumed_from_interrupted: true,
        },
        nextStep: 'resume_worker',
        nowIso,
      });
    }
    return resumed;
  });
}

/**
 * Resumes a paused Run in place with the same instruction semantics as interrupted resume:
 * keeps the prior checkpoint state, persists `resume_instruction` in checkpoint + recovery
 * metadata, and enqueues a durable `worker.steer` signal when an instruction is supplied.
 */
export function resumePausedRun(input: {
  readonly db: DatabaseSync;
  readonly store: RunStore;
  readonly runId: string;
  readonly instruction?: string | undefined;
  readonly nowIso?: string | undefined;
}): RunRow {
  if (redoInProgress.has(input.runId)) throw redoInProgressError(input.runId);
  const nowIso = input.nowIso ?? new Date().toISOString();
  return withImmediateTxIfNeeded(input.db, () => {
    const run = input.store.requireRun(input.runId);
    rejectNonWorkerRecoveryRun(run, 'resume');
    if (run.status !== 'paused') {
      throw new AiloraError(
        'ERR_CONFLICT',
        `Run "${run.id}" is ${run.status} and cannot be resumed from pause`,
      );
    }
    const instruction = input.instruction?.trim();
    const recoveryState = buildRecoveryState(run.recovery_state_json, {
      resumed_at: nowIso,
      ...(instruction ? { resume_instruction: instruction.slice(0, 4000) } : {}),
    });
    const leaseExpiresAt = new Date(Date.parse(nowIso) + 120_000).toISOString();
    const resumed = input.store.transitionRun(run.id, 'running', {
      reason: 'user_resumed',
      leaseOwner: 'resume_pending',
      leaseExpiresAt,
      recoveryState: { ...recoveryState },
      checkpointState: {
        ...latestCheckpointState(input.store, run.id),
        resumed_from_paused: true,
        ...(instruction ? { resume_instruction: instruction.slice(0, 4000) } : {}),
      },
      nextStep: 'resume_worker',
      nowIso,
    });
    enqueueResumeSteerIfNeeded({
      db: input.db,
      runId: run.id,
      threadId: run.thread_id,
      instruction: instruction ?? '',
      nowIso,
      via: 'paused_resume',
    });
    let rootRunId = run.id;
    const seen = new Set<string>();
    while (!seen.has(rootRunId)) {
      seen.add(rootRunId);
      const parentRow = input.db
        .prepare('SELECT parent_run_id FROM runs WHERE id = ?')
        .get(rootRunId) as { parent_run_id: string | null } | undefined;
      if (!parentRow?.parent_run_id) break;
      rootRunId = parentRow.parent_run_id;
    }
    input.db
      .prepare(
        'UPDATE task_acceptance_state SET paused_reason = NULL, updated_at = ? WHERE root_run_id = ?',
      )
      .run(nowIso, rootRunId);
    return resumed;
  });
}

export interface RedoInterruptedRunResult {
  readonly newRun: RunRow;
  readonly sourceRun: RunRow;
  readonly workspaceSeed?: SeedWorkspaceResult | undefined;
}

export type QuiesceRunSandboxJobsFn = (runIds: readonly string[]) => Promise<void> | void;

/**
 * Redoes an interrupted or failed Run as a brand-new protocol Run (new id, new workspace,
 * fresh checkpoints) reusing the original intent/acceptance criteria/input refs/session key and
 * non-ephemeral task metadata, and seeding prior workspace files + dependency trees when
 * `dataDir` is supplied (ADR-0088). An `interrupted` source Run transitions to `cancelled`; a
 * `failed` source Run preserves its honest `failed` status while recording `redone_as_run_id`.
 */
function isRedoableRun(db: DatabaseSync, run: RunRow): boolean {
  if (run.status === 'interrupted' || run.status === 'failed') return true;
  // Backward compatibility for historical blocked-unfinished rows (`billing_quota`,
  // `env_unavailable`, etc.) recorded before 3A mapped them cleanly to `failed`.
  if (run.status !== 'completed') return false;
  if (run.acceptance_status === 'failed' || run.acceptance_status === 'env_unavailable') {
    return true;
  }
  try {
    const stateRow = db
      .prepare(
        `SELECT paused_reason FROM task_acceptance_state
         WHERE root_run_id = ? AND paused_reason IS NOT NULL LIMIT 1`,
      )
      .get(run.id) as { paused_reason: string | null } | undefined;
    if (stateRow?.paused_reason) return true;
  } catch {
    // Ignore in minimal DB fixtures without task_acceptance_state.
  }
  return false;
}

function cleanupPartialWorkspaceDir(dataDir: string, runId: string): void {
  for (const subdir of [`tasks/${runId}`, `tasks/${runId}-home`]) {
    try {
      const safe = resolveSafeDataPath(dataDir, subdir);
      rmSync(safe.absPath, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup after aborted redo.
    }
  }
}

export async function redoInterruptedRun(input: {
  readonly db: DatabaseSync;
  readonly store: RunStore;
  readonly runId: string;
  readonly dataDir?: string | undefined;
  readonly instruction?: string | undefined;
  readonly traceId?: string | undefined;
  readonly nowIso?: string | undefined;
  readonly quiesceRunSandboxJobs?: QuiesceRunSandboxJobsFn | undefined;
}): Promise<RedoInterruptedRunResult> {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const sourceBefore = input.store.requireRun(input.runId);
  rejectNonWorkerRecoveryRun(sourceBefore, 'redo');
  if (!isRedoableRun(input.db, sourceBefore)) {
    throw new AiloraError(
      'ERR_CONFLICT',
      `Run "${sourceBefore.id}" is ${sourceBefore.status} and cannot be redone`,
    );
  }
  if (redoInProgress.has(sourceBefore.id)) throw redoInProgressError(sourceBefore.id);
  redoInProgress.add(sourceBefore.id);
  try {
    // Quiesce before the transaction commits a drainable queued Run so no drain pass can start
    // the new Run while workspace seeding is still pending. Kill failures leave active rows,
    // which keep seedWorkspaceFromPriorRun fail-closed below.
    if (input.quiesceRunSandboxJobs) {
      const quiesceRunIds = [
        sourceBefore.id,
        ...collectInterruptedDescendantIds(input.db, sourceBefore.id),
      ];
      try {
        await input.quiesceRunSandboxJobs(quiesceRunIds);
      } catch {
        // Best-effort: active sandbox_jobs rows still block workspace seeding below.
      }
    }
    return withImmediateTx(input.db, () => {
      const source = input.store.requireRun(input.runId);
      rejectNonWorkerRecoveryRun(source, 'redo');
      if (!isRedoableRun(input.db, source)) {
        throw new AiloraError(
          'ERR_CONFLICT',
          `Run "${source.id}" is ${source.status} and cannot be redone`,
        );
      }

      const initialCheckpointRow = input.db
        .prepare(
          `SELECT state_json FROM run_checkpoints
         WHERE run_id = ? ORDER BY rowid ASC LIMIT 1`,
        )
        .get(source.id) as { state_json: string } | undefined;
      const initialCheckpoint = parseJsonObject(initialCheckpointRow?.state_json);
      const taskMetaRow = input.db
        .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
        .get(source.id) as { value_json: string } | undefined;
      const sourceTaskMeta = parseJsonObject(taskMetaRow?.value_json);

      const baseIntent =
        (typeof initialCheckpoint['intent'] === 'string' && initialCheckpoint['intent'].trim()) ||
        (typeof sourceTaskMeta['intent'] === 'string' && sourceTaskMeta['intent'].trim()) ||
        source.title;
      const instruction = input.instruction?.trim();
      const instructionSuffix = instruction ? `\n\n补充要求：\n${instruction.slice(0, 2000)}` : '';
      const intentBudget = Math.max(0, 4000 - instructionSuffix.length);
      const intent = `${baseIntent.slice(0, intentBudget)}${instructionSuffix}`;

      const checkpointCriteria = Array.isArray(initialCheckpoint['acceptance_criteria'])
        ? (initialCheckpoint['acceptance_criteria'] as unknown[])
            .map((entry) => String(entry))
            .filter((entry) => entry.trim().length > 0)
        : [];
      const rowCriteria = parseJsonArray(source.acceptance_criteria_json)
        .map((entry) => String(entry))
        .filter((entry) => entry.trim().length > 0);
      const acceptanceCriteria = (
        checkpointCriteria.length > 0 ? checkpointCriteria : rowCriteria
      ).slice(0, 24);

      const checkpointInputRefs = Array.isArray(initialCheckpoint['input_refs'])
        ? (initialCheckpoint['input_refs'] as unknown[]).map((entry) => String(entry))
        : Array.isArray(sourceTaskMeta['input_refs'])
          ? (sourceTaskMeta['input_refs'] as unknown[]).map((entry) => String(entry))
          : [];

      const sessionKey =
        (typeof initialCheckpoint['session_key'] === 'string' &&
          initialCheckpoint['session_key'].trim()) ||
        `ailora:web:${source.thread_id}`;

      const credentialScope = parseJsonArray(source.credential_scope_json).filter(
        (entry): entry is string =>
          typeof entry === 'string' && /^cred:\/\/[a-z0-9._-]+$/.test(entry),
      );

      const agentRole = 'worker' as const;
      const workerRole =
        source.worker_role === 'lead' ||
        source.worker_role === 'subagent' ||
        source.worker_role === 'scheduled' ||
        source.worker_role === 'sop'
          ? source.worker_role
          : undefined;

      const verificationBriefRaw = parseJsonObject(source.verification_brief_json);
      const briefCandidate = VerificationBriefSchema.safeParse(verificationBriefRaw);
      const verificationBrief = briefCandidate.success ? briefCandidate.data : undefined;

      const sourceExecution = input.db
        .prepare('SELECT worker_adapter, routine_id, goal_id, dispatch_mode FROM runs WHERE id = ?')
        .get(source.id) as
        | {
            worker_adapter: string | null;
            routine_id: string | null;
            goal_id: string | null;
            dispatch_mode: string | null;
          }
        | undefined;
      const workerAdapter =
        sourceExecution?.worker_adapter &&
        ['builtin', 'codex', 'claude_code', 'acp', 'a2a', 'http_agent'].includes(
          sourceExecution.worker_adapter,
        )
          ? sourceExecution.worker_adapter
          : 'builtin';
      const dispatchMode =
        sourceExecution?.dispatch_mode === 'steer' || sourceExecution?.dispatch_mode === 'queue'
          ? sourceExecution.dispatch_mode
          : 'auto';

      const rawCommand: SpawnRunCommand = {
        schema_version: '1.0',
        idempotency_key: `redo:${source.id}:${randomUUID()}`,
        trace_id: input.traceId ?? source.trace_id,
        thread_id: source.thread_id,
        session_key: sessionKey,
        title: source.title,
        intent,
        acceptance_criteria: acceptanceCriteria,
        mode: source.mode === 'sop' && source.sop_id ? 'sop' : 'react',
        ...(source.mode === 'sop' && source.sop_id ? { sop_id: source.sop_id } : {}),
        credential_scope: credentialScope,
        constraints: {
          max_rounds: source.max_rounds,
          max_cost_usd: source.max_cost_usd,
          timeout_ms: source.timeout_ms,
          durability: source.durability,
        },
        input_refs: checkpointInputRefs,
        ...(source.worker_label ? { worker_label: source.worker_label } : {}),
        ...(workerRole ? { worker_role: workerRole } : {}),
        agent_role: agentRole,
        ...(source.parent_run_id ? { parent_run_id: source.parent_run_id } : {}),
        ...(verificationBrief ? { verification_brief: verificationBrief } : {}),
      };

      const spawned = input.store.spawnRun(rawCommand, nowIso);
      const newRun = spawned.run;
      const recoveryState = buildRecoveryState(newRun.recovery_state_json, {
        redo_of_run_id: source.id,
        reason: 'redo_requested',
      });

      const nextTaskMeta: Record<string, unknown> = {
        ...sourceTaskMeta,
        intent,
        input_refs: checkpointInputRefs,
      };
      if (
        sourceTaskMeta['delegate'] &&
        typeof sourceTaskMeta['delegate'] === 'object' &&
        !Array.isArray(sourceTaskMeta['delegate'])
      ) {
        nextTaskMeta['delegate'] = {
          ...(sourceTaskMeta['delegate'] as Record<string, unknown>),
          goal: intent,
        };
      }
      input.db
        .prepare(
          `INSERT INTO run_context (run_id, key, value_json, updated_at)
         VALUES (?, 'task_meta', ?, ?)
         ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
        )
        .run(newRun.id, JSON.stringify(nextTaskMeta), nowIso);

      const skillRows = input.db
        .prepare(
          `SELECT key, value_json FROM run_context
         WHERE run_id = ? AND key IN ('active_skill_slug', 'active_skill_scope')`,
        )
        .all(source.id) as Array<{ key: string; value_json: string }>;
      for (const skillRow of skillRows) {
        input.db
          .prepare(
            `INSERT INTO run_context (run_id, key, value_json, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          )
          .run(newRun.id, skillRow.key, skillRow.value_json, nowIso);
      }

      input.db
        .prepare(
          `UPDATE runs
         SET worker_adapter = ?, routine_id = ?, goal_id = ?, dispatch_mode = ?,
             recovery_state_json = ?, updated_at = ?
         WHERE id = ?`,
        )
        .run(
          workerAdapter,
          sourceExecution?.routine_id ?? null,
          sourceExecution?.goal_id ?? null,
          dispatchMode,
          JSON.stringify(recoveryState),
          nowIso,
          newRun.id,
        );

      appendAuditLog(input.db, {
        actor: 'system:recovery',
        plane: 'orchestrator',
        action: 'run.redo_requested',
        targetRef: newRun.id,
        metadata: {
          source_run_id: source.id,
          instruction: instruction ? instruction.slice(0, 500) : null,
        },
        timestamp: nowIso,
      });

      const sourceRecoveryState = buildRecoveryState(source.recovery_state_json, {
        reason: 'redo_requested',
        redone_as_run_id: newRun.id,
      });
      let updatedSource: RunRow;
      if (source.status === 'interrupted') {
        updatedSource = input.store.transitionRun(source.id, 'cancelled', {
          reason: 'redo_requested',
          recoveryState: { ...sourceRecoveryState },
          nowIso,
        });
      } else {
        input.db
          .prepare('UPDATE runs SET recovery_state_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(sourceRecoveryState), nowIso, source.id);
        updatedSource = input.store.requireRun(source.id);
      }
      cancelPendingCheckpointsForRun(input.db, source.id, {
        reason: 'redo_requested',
        nowMs: Date.parse(nowIso),
      });
      for (const childId of collectInterruptedDescendantIds(input.db, source.id)) {
        const child = input.store.getRunById(childId);
        if (!child || child.status !== 'interrupted') continue;
        input.store.transitionRun(child.id, 'cancelled', {
          reason: 'parent_redo_requested',
          recoveryState: buildRecoveryState(child.recovery_state_json, {
            reason: 'redo_requested',
            redone_as_run_id: newRun.id,
          }),
          nowIso,
        });
        cancelPendingCheckpointsForRun(input.db, child.id, {
          reason: 'parent_redo_requested',
          nowMs: Date.parse(nowIso),
        });
      }

      // Complete workspace seeding BEFORE the transaction commits `newRun` as `queued`, so no
      // concurrent drain can ever pick up the run against an empty or half-copied workspace.
      let workspaceSeed: SeedWorkspaceResult | undefined;
      if (input.dataDir) {
        try {
          workspaceSeed = seedWorkspaceFromPriorRun({
            dataDir: input.dataDir,
            sourceRunId: updatedSource.id,
            targetRunId: newRun.id,
            mode: 'full',
            sourceHasActiveJobs: hasActiveSandboxJobsForRun(input.db, updatedSource.id),
          });
          if (workspaceSeed.seeded) {
            input.db
              .prepare(
                `INSERT INTO run_context (run_id, key, value_json, updated_at)
               VALUES (?, 'workspace_seed', ?, ?)
               ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
              )
              .run(
                newRun.id,
                JSON.stringify({
                  source_run_id: updatedSource.id,
                  ...workspaceSeed,
                  seeded_at: nowIso,
                }),
                nowIso,
              );
          }
        } catch (err) {
          cleanupPartialWorkspaceDir(input.dataDir, newRun.id);
          throw err;
        }
      }

      return {
        newRun: input.store.requireRun(newRun.id),
        sourceRun: updatedSource,
        ...(workspaceSeed ? { workspaceSeed } : {}),
      };
    });
  } finally {
    redoInProgress.delete(sourceBefore.id);
  }
}
