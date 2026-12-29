import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_SANDBOX_IMAGE,
  type AcceptanceEvidence,
  type BrowserSessionPort,
  type EvalBudgetTier,
  type LlmStreamActivityEvent,
  type RouteDecision,
  type VerificationDecision,
} from '@ailora/protocol';
import type { ApprovalGate } from '../../approval/index.js';
import type { SandboxClientLike } from '../../capabilities/index.js';
import type { ModelGateway } from '../../llm/index.js';
import {
  BuiltinGeneralWorkerAdapter,
  type WorkerExecutionContext,
  type WorkerRunResult,
  type WorkerStreamProgressOptions,
  type WorkerTaskSpec,
} from '../../worker/index.js';
import {
  cleanupStagedEvaluatorArtifacts,
  fallbackEvaluatorVerdict,
  loadPersistedEvaluatorVerdict,
  parseEvaluatorVerdictSummary,
  persistEvaluatorVerdict,
  selectEvaluatorBudgetTier,
  stageEvaluatorArtifacts,
  type EvaluatorVerdictSummary,
  type StagedEvaluatorArtifacts,
} from '../../worker/evaluator/index.js';
import type { RunRow, RunStore } from '../checkpointer.js';
import {
  getBoundRunLiveActivityRegistry,
  wrapGatewayWithLiveActivity,
  type RunLiveActivityRegistry,
} from '../live-activity.js';
import { setRunAcceptancePhase } from '../watchdog.js';
import {
  canonicalKindForArtifact,
  parseRunContextJson,
  runtimeSafeTitle,
  safeText,
  writeRunContextJsonValue,
  type BriefJson,
  type CollectedArtifact,
} from './artifacts.js';
import { persistVerificationDecision, nextVerificationId } from './handoff.js';
import { getOrCreateTaskState, getTaskRemainingCostUsd } from './retry-policy.js';

function extractContextLibraryItemIds(inputRefs: unknown): string[] {
  if (!Array.isArray(inputRefs)) return [];
  const ids: string[] = [];
  for (const ref of inputRefs) {
    if (typeof ref !== 'string') continue;
    const match = /(?<![a-z0-9_])lib_[A-Za-z0-9_-]{4,64}/i.exec(ref.trim());
    if (!match || !match[0]) continue;
    if (!ids.includes(match[0])) ids.push(match[0]);
    if (ids.length >= 24) break;
  }
  return ids;
}

function buildEvaluatorPacket(params: {
  readonly goal: string;
  readonly criteria: readonly string[];
  readonly artifacts: readonly CollectedArtifact[];
  readonly carrierEvidence: readonly AcceptanceEvidence[];
  readonly routeDecision: RouteDecision;
  readonly brief: BriefJson;
  readonly contextLibraryItemIds: readonly string[];
}): Record<string, unknown> {
  const humanCriteria = new Set(
    (params.brief.human_judgment_criteria ?? []).map((criterion) => String(criterion).trim()),
  );
  const styleNotes = new Set((params.brief.style_notes ?? []).map((note) => String(note).trim()));
  const objectiveCriteria = params.criteria.filter(
    (criterion) => !humanCriteria.has(criterion.trim()) && !styleNotes.has(criterion.trim()),
  );
  return {
    goal: params.goal,
    criteria: objectiveCriteria,
    artifacts: params.artifacts.map((artifact) => ({
      title: artifact.title,
      kind: artifact.kind,
      presentation_surface: artifact.presentationSurface ?? 'micro_card',
      library_item_id: artifact.libraryItemId ?? null,
      path_ref: artifact.pathRef ?? null,
      mime_type: artifact.mimeType ?? null,
      bytes: artifact.bytes,
      sha256: artifact.sha256 ?? null,
    })),
    context_library_item_ids: [...params.contextLibraryItemIds],
    deterministic_evidence: params.carrierEvidence.slice(0, 32),
    verification_route: params.routeDecision.route,
    route_flags: params.brief.flags ?? {},
  };
}

export function pickEvaluatorTier(params: {
  readonly artifacts: readonly CollectedArtifact[];
  readonly brief: BriefJson;
  readonly routeDecision: RouteDecision;
  readonly verifyDepthOverride?: 'auto' | 'deep' | undefined;
}): EvalBudgetTier {
  const kinds = params.artifacts.map((artifact) =>
    artifact.presentationSurface === 'app_bundle'
      ? 'app_bundle'
      : canonicalKindForArtifact(artifact),
  );
  return selectEvaluatorBudgetTier({
    deliverableCount: params.artifacts.length,
    artifactKinds: kinds,
    flags: params.brief.flags,
    deepSignal:
      kinds.includes('app_bundle') ||
      params.brief.verify_depth === 'deep' ||
      params.verifyDepthOverride === 'deep' ||
      params.routeDecision.reason_codes.includes('explicit_deep_verification'),
  });
}

export function parseVerdictFromRun(
  db: DatabaseSync,
  verifierRunId: string,
  verifierRes: WorkerRunResult,
): EvaluatorVerdictSummary {
  // A submit_verdict tool call may persist a pass before cancellation/timeout/failure lands.
  // Only a completed evaluator run can contribute a submitted verdict; every other terminal
  // status fails closed to unavailable regardless of what was persisted mid-run.
  if (verifierRes.status !== 'completed') {
    const reason =
      verifierRes.errorCode === 'ERR_EVALUATOR_HARD_BUDGET' ||
      verifierRes.errorCode === 'ERR_EVALUATOR_BUDGET_CHECKPOINT'
        ? 'budget_exhausted'
        : verifierRes.errorCode === 'ERR_EVALUATOR_MODEL_UNAVAILABLE'
          ? 'model_unavailable'
          : 'env_unavailable';
    const defaultMessage =
      verifierRes.status === 'cancelled'
        ? 'Evaluator was cancelled before submitting a verdict.'
        : verifierRes.status === 'interrupted'
          ? 'Evaluator was interrupted before submitting a verdict.'
          : 'Evaluator did not complete and submit a valid verdict.';
    return fallbackEvaluatorVerdict(
      verifierRes.errorMessage ?? verifierRes.errorCode ?? defaultMessage,
      reason,
    );
  }
  const persisted = loadPersistedEvaluatorVerdict(db, verifierRunId);
  if (persisted) return persisted;
  const parsed = parseEvaluatorVerdictSummary(verifierRes.summary ?? '');
  if (parsed) return parsed;
  return fallbackEvaluatorVerdict(
    verifierRes.errorMessage ??
      verifierRes.errorCode ??
      'Evaluator did not submit a valid verdict.',
    'env_unavailable',
  );
}

export interface CleanRoomEvaluatorOutcome {
  readonly decision: VerificationDecision;
  readonly verifierRunId: string | null;
  readonly verdict: EvaluatorVerdictSummary;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
}

/**
 * Dispatches the Clean-Room Evaluator as a fresh root verifier run sibling. It freezes the
 * artifacts into `data/artifacts/eval_*`, sends only objective criteria + artifact manifest +
 * carrier facts (never human judgment criteria or user conversation), and records a unified
 * VerificationDecision. The evaluator runtime enforces strong-evidence submit_verdict and can
 * never mark a failed carrier check as pass.
 */
export async function runCleanRoomEvaluator(params: {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly store: RunStore;
  readonly gateway: ModelGateway;
  readonly subjectRun: RunRow;
  readonly handoffId: string;
  readonly goal: string;
  readonly criteria: readonly string[];
  readonly artifacts: readonly CollectedArtifact[];
  readonly carrierEvidence: readonly AcceptanceEvidence[];
  readonly verificationRoute: RouteDecision['route'];
  readonly routeDecision: RouteDecision;
  readonly brief: BriefJson;
  readonly verifyDepthOverride?: 'auto' | 'deep' | undefined;
  readonly workspaceSubdir: string;
  readonly attempt: number;
  readonly threadId: string;
  readonly traceId: string;
  readonly abortSignal: AbortSignal;
  readonly sandboxClient?: SandboxClientLike | null | undefined;
  readonly sandboxImage?: string | undefined;
  readonly browserPort?: BrowserSessionPort | undefined;
  readonly approvalGate?: ApprovalGate | undefined;
  readonly liveActivityRegistry?: RunLiveActivityRegistry | undefined;
}): Promise<CleanRoomEvaluatorOutcome> {
  const verificationId = nextVerificationId();
  let verifierRunId: string | null = null;
  let verifierRes: WorkerRunResult;
  let staged: StagedEvaluatorArtifacts | null = null;
  const tier: EvalBudgetTier = pickEvaluatorTier({
    artifacts: params.artifacts,
    brief: params.brief,
    routeDecision: params.routeDecision,
    verifyDepthOverride: params.verifyDepthOverride,
  });
  const taskRootRunId = (() => {
    let cursor = params.subjectRun.id;
    const seen = new Set<string>();
    while (!seen.has(cursor)) {
      seen.add(cursor);
      const row = params.db.prepare('SELECT parent_run_id FROM runs WHERE id = ?').get(cursor) as
        { parent_run_id: string | null } | undefined;
      if (!row?.parent_run_id) return cursor;
      cursor = row.parent_run_id;
    }
    return cursor;
  })();
  getOrCreateTaskState(params.db, taskRootRunId);
  const remaining = getTaskRemainingCostUsd(
    params.db,
    params.store,
    taskRootRunId,
    params.subjectRun,
  );
  if (Number.isFinite(remaining) && remaining < 0.01) {
    const verdict = fallbackEvaluatorVerdict(
      'Remaining task cost budget is insufficient to dispatch the evaluator.',
      'budget_exhausted',
    );
    const decision: VerificationDecision = {
      verification_id: verificationId,
      run_id: params.subjectRun.id,
      handoff_id: params.handoffId,
      verdict: 'unavailable',
      reasons: [...verdict.reasons],
      evidence_refs: [],
      required_changes: [],
      checked_at: new Date().toISOString(),
      verifier_profile: 'evaluator:clean-room',
    };
    persistVerificationDecision(params.db, decision, null);
    return {
      decision,
      verifierRunId: null,
      verdict,
      errorCode: 'ERR_EVALUATOR_HARD_BUDGET',
      errorMessage: 'Remaining task cost budget is insufficient to dispatch the evaluator.',
    };
  }

  const contextLibraryItemIds = (() => {
    const meta = parseRunContextJson<{ input_refs?: unknown }>(
      params.db,
      params.subjectRun.id,
      'task_meta',
    );
    return extractContextLibraryItemIds(meta?.input_refs);
  })();
  const packet = buildEvaluatorPacket({
    goal: params.goal,
    criteria: params.criteria,
    artifacts: params.artifacts,
    carrierEvidence: params.carrierEvidence,
    routeDecision: params.routeDecision,
    brief: params.brief,
    contextLibraryItemIds,
  });

  try {
    staged = stageEvaluatorArtifacts({
      dataDir: params.dataDir,
      runId: params.subjectRun.id,
      artifacts: params.artifacts.map((artifact) => ({
        artifactId: artifact.libraryItemId ?? artifact.artifactId,
        ...(artifact.libraryItemId ? { libraryItemId: artifact.libraryItemId } : {}),
        title: artifact.title,
        kind: artifact.kind,
        ...(artifact.storagePath ? { storagePath: artifact.storagePath } : {}),
        ...(artifact.pathRef ? { pathRef: artifact.pathRef } : {}),
        ...(artifact.mimeType ? { mimeType: artifact.mimeType } : {}),
        ...(artifact.presentationSurface
          ? { presentationSurface: artifact.presentationSurface }
          : {}),
        ...(artifact.bundleManifestJson ? { bundleManifestJson: artifact.bundleManifestJson } : {}),
      })),
    });
    const title = `核验：${safeText(params.subjectRun.title, 80, '交付物')}`;
    const intent = [
      'Clean-room evaluation of a frozen artifact snapshot.',
      `Route: ${params.verificationRoute}`,
      `Artifacts: ${params.artifacts.length}`,
      `Criteria: ${params.criteria.length}`,
      'Use only verifier tools and finish with submit_verdict.',
    ].join(' ');
    const verifierTimeoutMs = tier === 'deep' ? 900_000 : tier === 'standard' ? 480_000 : 180_000;
    const spawned = params.store.spawnRun({
      schema_version: '1.0',
      idempotency_key: `verifier:${params.subjectRun.id}:${params.handoffId}:${params.attempt}:${randomUUID().slice(0, 8)}`,
      trace_id: params.traceId,
      thread_id: params.threadId,
      session_key: `ailora:web:${params.threadId}`,
      title,
      intent,
      acceptance_criteria: [],
      mode: 'react',
      credential_scope: [],
      constraints: {
        max_rounds: 50,
        max_cost_usd: Math.max(0.01, Math.min(25, Number.isFinite(remaining) ? remaining : 1.0)),
        timeout_ms: verifierTimeoutMs,
        durability: 'async',
      },
      input_refs: [],
      worker_label: 'Ailora Clean-Room Evaluator',
      worker_role: 'subagent',
      agent_role: 'verifier',
      verification_brief: { deliverable_count: 0 },
    });
    verifierRunId = spawned.run.id;
    // ADR-0086: give the verifier stage its own lifecycle budget in watchdog so a worker run
    // that legitimately finished near its worker timeout is not killed mid-verification.
    setRunAcceptancePhase(params.db, params.subjectRun.id, {
      phase: 'verifier',
      started_at: new Date().toISOString(),
      budget_ms: verifierTimeoutMs + 60_000,
      verifier_run_id: verifierRunId,
    });
    const snapshotMetadata = {
      snapshot_id: staged.snapshotId,
      artifact_subdir: staged.artifactSubdir,
      artifact_sha256: staged.artifactSha256,
      entry_path: staged.entryPath,
      entry_surface: staged.entrySurface,
      files: staged.files,
      artifacts: staged.artifacts,
    };
    writeRunContextJsonValue(params.db, verifierRunId, 'task_meta', {
      subject_run_id: params.subjectRun.id,
      evaluator_task_root_run_id: taskRootRunId,
      handoff_id: params.handoffId,
      verification_id: verificationId,
      workspace_subdir: params.workspaceSubdir,
      verification_packet: packet,
    });
    params.store.transitionRun(verifierRunId, 'running', {
      leaseOwner: 'evaluator-pipeline',
      leaseExpiresAt: new Date(Date.now() + 950_000).toISOString(),
    });

    const adapter = new BuiltinGeneralWorkerAdapter();
    const evaluatorAbort = new AbortController();
    const abortRelay = (): void => evaluatorAbort.abort();
    if (params.abortSignal.aborted) evaluatorAbort.abort();
    else params.abortSignal.addEventListener('abort', abortRelay, { once: true });
    const timeoutMs = tier === 'deep' ? 900_000 : tier === 'standard' ? 480_000 : 180_000;
    const timer = setTimeout(() => evaluatorAbort.abort(), Math.max(1_000, timeoutMs));
    timer.unref?.();
    const spec: WorkerTaskSpec = {
      runId: verifierRunId,
      threadId: params.threadId,
      traceId: params.traceId,
      title,
      intent,
      mode: 'react',
      adapter: 'builtin',
      agentRole: 'verifier',
      acceptanceCriteria: [],
      workspaceSubdir: `tasks/${verifierRunId}`,
      maxRounds: 50,
      maxCostUsd: Math.max(0.01, Math.min(25, Number.isFinite(remaining) ? remaining : 1.0)),
      timeoutMs,
      inputRefs: [],
      metadata: {
        subject_run_id: params.subjectRun.id,
        handoff_id: params.handoffId,
        verification_id: verificationId,
        verification_packet: packet,
        evaluator_snapshot: snapshotMetadata,
        evaluator_budget_tier: tier,
        evaluator_task_root_run_id: taskRootRunId,
        carrier_evidence: params.carrierEvidence.slice(0, 32),
      },
    };
    const liveActivityRegistry =
      params.liveActivityRegistry ?? getBoundRunLiveActivityRegistry(taskRootRunId);
    const verifyStartedAtMs = Date.now();
    let verifyLastStreamedBytes = 0;
    let verifyStepIndex = 0;
    const recordVerifyingActivity = (input: {
      readonly stepIndex?: number | undefined;
      readonly toolName?: string | undefined;
      readonly streamedBytes?: number | undefined;
      readonly elapsedMs?: number | undefined;
    }): void => {
      if (!liveActivityRegistry) return;
      liveActivityRegistry.record({
        runId: taskRootRunId,
        threadId: params.threadId,
        phase: 'verifying',
        ...(input.stepIndex !== undefined ? { stepIndex: input.stepIndex } : {}),
        ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
        streamedBytes: input.streamedBytes ?? verifyLastStreamedBytes,
        elapsedMs: Math.max(input.elapsedMs ?? 0, Math.max(0, Date.now() - verifyStartedAtMs)),
      });
    };
    const evaluatorOnStreamProgress = (event: LlmStreamActivityEvent): void => {
      verifyStepIndex = event.stepIndex;
      verifyLastStreamedBytes = event.streamedBytes;
      recordVerifyingActivity({
        stepIndex: event.stepIndex,
        toolName: event.toolName,
        streamedBytes: event.streamedBytes,
        elapsedMs: event.elapsedMs,
      });
    };
    const evaluatorOnToolExecutionStart = (info: {
      readonly toolName: string;
      readonly toolCallId?: string | undefined;
      readonly input?: unknown;
    }): void => {
      recordVerifyingActivity({
        stepIndex: verifyStepIndex,
        toolName: info.toolName,
        streamedBytes: verifyLastStreamedBytes,
      });
    };
    const evaluatorGateway = liveActivityRegistry
      ? wrapGatewayWithLiveActivity(params.gateway, {
          onStreamProgress: evaluatorOnStreamProgress,
          onToolExecutionStart: evaluatorOnToolExecutionStart,
        })
      : params.gateway;
    recordVerifyingActivity({ stepIndex: 0, streamedBytes: 0, elapsedMs: 0 });

    const ctx: WorkerExecutionContext & WorkerStreamProgressOptions = {
      db: params.db,
      dataDir: params.dataDir,
      gateway: evaluatorGateway,
      approvalGate:
        params.approvalGate ??
        ({
          verifyAndConsumeGrant: () => {
            throw new Error('ApprovalGate unavailable');
          },
        } as unknown as ApprovalGate),
      sandboxClient: params.sandboxClient ?? undefined,
      sandboxImage: params.sandboxImage ?? DEFAULT_SANDBOX_IMAGE,
      sandboxAvailable: Boolean(params.sandboxClient),
      ...(params.browserPort
        ? { browserSessionManager: params.browserPort as BrowserSessionPort }
        : {}),
      abortSignal: evaluatorAbort.signal,
      drainSteers: () => [],
      ...(liveActivityRegistry ? { onStreamProgress: evaluatorOnStreamProgress } : {}),
    };
    try {
      verifierRes = await adapter.execute(spec, ctx);
    } catch (error) {
      verifierRes = {
        status: 'failed',
        summary: '',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_EVALUATOR_EXECUTION',
        errorMessage: error instanceof Error ? error.message : 'Evaluator execution failed.',
      };
    } finally {
      clearTimeout(timer);
      params.abortSignal.removeEventListener('abort', abortRelay);
      if (!evaluatorAbort.signal.aborted) evaluatorAbort.abort();
    }

    const verdict = parseVerdictFromRun(params.db, verifierRunId, verifierRes);
    // Always overwrite any mid-run submitted verdict so a cancelled/failed/timeout run cannot
    // leave a stale persisted pass behind for later readers.
    persistEvaluatorVerdict(params.db, verifierRunId, verdict);
    const latestVerifier = params.store.getRunById(verifierRunId);
    if (latestVerifier && latestVerifier.status === 'running') {
      if (verifierRes.status === 'interrupted') {
        params.store.transitionRun(verifierRunId, 'interrupted', {
          reason: 'evaluator_interrupted',
        });
      } else if (verifierRes.status === 'completed' && verdict.verdict !== 'unavailable') {
        params.store.transitionRun(verifierRunId, 'completed', {
          reason: 'evaluator_completed',
          acceptanceStatus: verdict.verdict === 'pass' ? 'verified_pass' : 'failed',
        });
      } else if (verifierRes.status === 'cancelled' || evaluatorAbort.signal.aborted) {
        params.store.transitionRun(verifierRunId, 'failed', {
          reason: verifierRes.errorCode ?? 'evaluator_cancelled',
          acceptanceStatus: 'env_unavailable',
        });
      } else {
        params.store.transitionRun(verifierRunId, 'failed', {
          reason: verifierRes.errorCode ?? 'evaluator_unavailable',
          acceptanceStatus: 'env_unavailable',
        });
      }
    }
    // Never retain raw verdict JSON in the user-visible run summary column.
    params.db
      .prepare('UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ?')
      .run(`verifier_decision:${verdict.verdict}`, new Date().toISOString(), verifierRunId);

    const decision: VerificationDecision = {
      verification_id: verificationId,
      run_id: params.subjectRun.id,
      handoff_id: params.handoffId,
      verdict: verdict.verdict,
      reasons: verdict.reasons.slice(0, 32),
      evidence_refs: verdict.evidence_refs.slice(0, 64),
      required_changes: verdict.required_changes.slice(0, 32),
      checked_at: new Date().toISOString(),
      verifier_profile: 'evaluator:clean-room',
    };
    persistVerificationDecision(params.db, decision, verifierRunId);
    return {
      decision,
      verifierRunId,
      verdict,
      ...(verifierRes.errorCode ? { errorCode: verifierRes.errorCode } : {}),
      ...(verifierRes.errorMessage ? { errorMessage: verifierRes.errorMessage } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'evaluator dispatch failed';
    const verdict = fallbackEvaluatorVerdict(
      `Evaluator dispatch failed: ${message}`,
      'env_unavailable',
    );
    const decision: VerificationDecision = {
      verification_id: verificationId,
      run_id: params.subjectRun.id,
      handoff_id: params.handoffId,
      verdict: 'unavailable',
      reasons: [...verdict.reasons],
      evidence_refs: [],
      required_changes: [],
      checked_at: new Date().toISOString(),
      verifier_profile: 'evaluator:clean-room',
    };
    persistVerificationDecision(params.db, decision, verifierRunId);
    if (verifierRunId) {
      const latest = params.store.getRunById(verifierRunId);
      if (latest && latest.status === 'running') {
        try {
          params.store.transitionRun(verifierRunId, 'failed', {
            reason: 'evaluator_dispatch_failed',
            acceptanceStatus: 'env_unavailable',
          });
        } catch {
          // best-effort transition; decision remains unavailable
        }
      }
    }
    return {
      decision,
      verifierRunId,
      verdict,
      errorCode: 'ERR_EVALUATOR_DISPATCH_FAILED',
      errorMessage: message,
    };
  } finally {
    cleanupStagedEvaluatorArtifacts(staged);
  }
}

export function extractEvaluatorLibraryIds(inputRefs: unknown): string[] {
  return extractContextLibraryItemIds(inputRefs);
}

export { runtimeSafeTitle };
