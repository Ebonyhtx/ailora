import { existsSync, lstatSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  MAX_BOARD_HTML_BYTES,
  ROUTE_MAPPING_VERSION,
  sanitizeBoardHtml,
  type AcceptanceAction,
  type AcceptanceEvidence,
  type AcceptanceSafeSummaryKey,
  type FailureClass,
  type SubagentHandoff,
  type VerificationDecision,
  type VerificationVerdict,
} from '@ailora/protocol';
import {
  hasValidHostHtmlSmokeReceipt,
  recordHostHtmlSmokeReceipt,
} from '../../config/html-smoke-receipt.js';
import { isRunExternalCommitmentPreapproved } from '../../config/system-meta.js';
import { resolveSafeDataPath } from '../../config/workspace-fs.js';
import { appendAuditLog, parseAcceptanceCriteriaJson } from '../../db/index.js';
import { projectModelText } from '../../llm/index.js';
import type { WorkerRunResult } from '../../worker/index.js';
import { verifyInteractiveAppHtml } from '../../worker/skills/interactive-app.js';
import {
  loadPersistedEvaluatorVerdict,
  parseEvaluatorVerdictSummary,
} from '../../worker/evaluator/index.js';
import type { RunRow } from '../checkpointer.js';
import { normalizeRunAgentRole } from '../agent-roles.js';
import {
  ACCEPTANCE_PHASE_BUDGET_MS,
  clearRunAcceptancePhase,
  setRunAcceptancePhase,
  setRunRepairPhase,
} from '../watchdog.js';
import {
  ACCEPTANCE_BUDGET_RESUME_DELIVERABLES_KEY,
  ACCEPTANCE_PENDING_GATE_DELIVERABLES_KEY,
  clearRunContextValue,
  collectArtifacts,
  getRootRunId,
  hasStaticFallbackEvidence,
  isInteractiveAppRun,
  isRootWorker,
  parseBrief,
  parseRunContextJson,
  runtimeSafeTitle,
  sha256Hex,
  writeRunContextJsonValue,
  type CollectedArtifact,
} from './artifacts.js';
import { inspectCarrierFloorStage } from './carrier-floor.js';
import {
  persistAcceptanceDecision,
  presentStructuredOutcome,
  type RunAcceptancePipelineInput,
  type RunAcceptancePipelineResult,
} from './decision.js';
import { runCleanRoomEvaluator } from './evaluator-dispatch.js';
import {
  evidenceFromInspection,
  failureFingerprintSet,
  verifierEvidence,
  type NormalizedInspection,
} from './evidence.js';
import { resolveHumanDeliveryGate } from './human-gate.js';
import {
  buildStructuredHandoff,
  resolveHandoffId,
  persistVerificationDecision,
  nextVerificationId,
} from './handoff.js';
import { runReservedDefectRepair, shouldEscalateRepairToDeep } from './repair.js';
import {
  classifyWorkerFailure,
  failureActionFor,
  failureObject,
  getOrCreateTaskState,
  mapFailureToSafeKey,
  reserveInfraRetry,
  setTaskPausedReason,
} from './retry-policy.js';
import { loadRouteDecision, reconcileRoute } from './route.js';

export * from './artifacts.js';
export * from './carrier-floor.js';
export * from './decision.js';
export * from './evaluator-dispatch.js';
export * from './evidence.js';
export * from './handoff.js';
export * from './human-gate.js';
export * from './repair.js';
export * from './retry-policy.js';
export * from './route.js';

export { projectModelText };

function getOrCreateRouteForRun(run: RunRow, criteria: readonly string[]) {
  return loadRouteDecision(run, criteria);
}

const MACHINE_PASS_CACHE_KEY = 'acceptance_machine_pass_v1';

interface MachinePassCacheRecord {
  readonly digest: string;
  readonly route: string;
  readonly ruleId: string;
  readonly briefVersion: number;
  readonly criteria: readonly string[];
  readonly decision: VerificationDecision;
}

/**
 * Content digest of the evaluated artifact set. Human delivery-checkpoint approval resumes the
 * worker for a final finish turn; when the frozen artifacts, route, brief version and objective
 * criteria are unchanged, the prior Clean-Room Evaluator pass still truthfully covers the same
 * snapshot and is reused instead of dispatching a duplicate evaluator run.
 */
function artifactSnapshotDigest(artifacts: readonly CollectedArtifact[]): string {
  return sha256Hex(
    artifacts
      .map((artifact) =>
        [
          artifact.libraryItemId ?? artifact.artifactId,
          artifact.kind,
          String(artifact.bytes),
          artifact.sha256 ?? '',
          artifact.presentationSurface ?? 'micro_card',
          artifact.bundleManifestJson ? sha256Hex(artifact.bundleManifestJson) : '',
        ].join(':'),
      )
      .sort()
      .join('|'),
  );
}

function mergeVerificationEvidence(
  existing: readonly AcceptanceEvidence[],
  decision: VerificationDecision | null,
): AcceptanceEvidence[] {
  if (!decision) return [...existing];
  return [...existing.filter((entry) => entry.kind !== 'verifier'), verifierEvidence(decision)];
}

function isBillingReasonText(text: string): boolean {
  return /billing|quota|insufficient[\s_-]*(?:balance|funds|credits?)|余额不足|请充值|out of credits?/i.test(
    text,
  );
}

/**
 * Acceptance pipeline for a completed/failed worker Run (ADR-0069 Phase 3):
 * Layer 0 carrier floor (read-only, fact-only, no LLM) → Clean-Room Evaluator only for
 * `independent_eval` (with strong-evidence verdict and elastic budget/fuses) → orthogonal human
 * gate → single main presentation exit. Honest acceptance states: verified_pass,
 * surface_only_unverified, failed, env_unavailable (legacy unknown for no-deliverable runs).
 */
export async function runAcceptancePipeline(
  input: RunAcceptancePipelineInput,
): Promise<RunAcceptancePipelineResult> {
  if (!input.abortSignal.aborted && input.store.getRunById(input.run.id)?.status === 'running') {
    setRunAcceptancePhase(input.db, input.run.id, {
      phase: 'acceptance',
      started_at: new Date().toISOString(),
      budget_ms: ACCEPTANCE_PHASE_BUDGET_MS,
    });
  }
  try {
    return await runWorkerAcceptancePipeline(input);
  } finally {
    clearRunAcceptancePhase(input.db, input.run.id);
  }
}

async function runWorkerAcceptancePipeline(
  input: RunAcceptancePipelineInput,
): Promise<RunAcceptancePipelineResult> {
  const { db, dataDir, store, run, agentRole } = input;
  let currentRun = run;
  let brief = parseBrief(currentRun);
  const rootRunId = getRootRunId(db, run.id);
  let taskState = getOrCreateTaskState(db, rootRunId);
  const handoffId = resolveHandoffId(db, run.id);
  const isReminder = input.isReminder === true;
  const rootWorker = isRootWorker(run);
  const canPresentViaMain = rootWorker && !isReminder;
  const canPostWithoutMain = rootWorker && !isReminder;

  let res = input.res;
  let roundsDelta = 0;
  let repaired = false;
  let verification: VerificationDecision | null = null;
  let verificationRefs: string[] = [];
  const humanCheckpointRefs: string[] = [];
  let criteria =
    currentRun.acceptance_criteria_json !== undefined
      ? parseAcceptanceCriteriaJson(currentRun.acceptance_criteria_json)
      : [...input.criteria];
  let routeDecision = getOrCreateRouteForRun(currentRun, criteria);
  let allEvidence: AcceptanceEvidence[] = [];
  let failureClass: FailureClass | null = null;
  let failureInternalCode: string | undefined;
  let status: SubagentHandoff['status'] = 'completed';
  let action: AcceptanceAction = 'deliver';
  let safeSummaryKey: AcceptanceSafeSummaryKey = 'delivered';
  let includeDeliverables = true;
  let handoffStatusOverride: SubagentHandoff['status'] = 'completed';
  let acceptanceStatus: RunAcceptancePipelineResult['acceptanceStatus'] = 'unknown';
  let unresolved: string[] = [];
  let artifacts: CollectedArtifact[] = [];
  let inspection: NormalizedInspection = {
    passed: false,
    status: 'unavailable',
    note: 'carrier_not_run',
    acceptance_evidence: [],
    static_floor_used: false,
  };
  let machineAccepted = false;
  let acceptedRoute: 'none' | 'surface_only' | 'independent_eval' = 'none';
  let repairAbortedResult: RunAcceptancePipelineResult | null = null;

  // Honest pending-check deliverables: even when automatic verification cannot run
  // (`env_unavailable`), artifacts and app boards that already exist stay visible to the user
  // with their honest state; the feature never fabricates `verified_pass`.
  const hasPendingDeliverables = (): boolean =>
    artifacts.length > 0 || runTreeHasBoardDeliverables(db, run.id);

  const refreshLatestBrief = (): void => {
    const latest = store.getRunById(run.id);
    if (!latest) return;
    currentRun = latest;
    brief = parseBrief(currentRun);
    if (currentRun.acceptance_criteria_json !== undefined) {
      criteria = parseAcceptanceCriteriaJson(currentRun.acceptance_criteria_json);
    }
    routeDecision = getOrCreateRouteForRun(currentRun, criteria);
  };

  const runOneAttempt = async (options?: {
    readonly idempotencyKey?: string | undefined;
  }): Promise<WorkerRunResult> => {
    try {
      if (options?.idempotencyKey) {
        writeRunContextJsonValue(db, run.id, 'active_attempt_idempotency_key', {
          key: options.idempotencyKey,
        });
      }
      const result = await input.executeAttempt(options);
      roundsDelta += 1;
      refreshLatestBrief();
      return result;
    } catch (err) {
      return {
        status: 'failed',
        summary: '',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_INTERNAL',
        errorMessage: err instanceof Error ? err.message : 'worker execution failed',
      };
    }
  };

  let layer0BrowserSmokeVerified = false;
  let layer0HtmlSmokeError: string | null = null;
  let currentVerifyDepthOverride: 'auto' | 'deep' | undefined;

  const collectAndReconcile = async (): Promise<void> => {
    layer0BrowserSmokeVerified = false;
    layer0HtmlSmokeError = null;
    artifacts = collectArtifacts({
      db,
      dataDir,
      runId: run.id,
      workspaceSubdir: input.workspaceSubdir,
      resArtifacts: res.artifacts,
      includeTree: false,
      adapterKind: input.adapterKind,
    });
    const isSingleMicroHtml =
      artifacts.length === 1 &&
      artifacts[0]?.kind === 'static_html' &&
      artifacts[0]?.presentationSurface !== 'app_bundle' &&
      artifacts[0].bytes <= MAX_BOARD_HTML_BYTES;
    if (isSingleMicroHtml) {
      const target = artifacts[0]!;
      layer0BrowserSmokeVerified = hasValidHostHtmlSmokeReceipt(db, run.id, target.sha256);
      if (!layer0BrowserSmokeVerified && input.browserPort && target.storagePath) {
        try {
          const safe = resolveSafeDataPath(dataDir, target.storagePath);
          if (existsSync(safe.absPath)) {
            const st = lstatSync(safe.absPath);
            if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_BOARD_HTML_BYTES) {
              const rawHtml = readFileSync(safe.absPath, 'utf8');
              const verified = await verifyInteractiveAppHtml(rawHtml, {
                runBrowserSmoke: true,
                browserPort: input.browserPort,
                runId: run.id,
              });
              if (verified.ok && verified.smokeTestedInBrowser) {
                recordHostHtmlSmokeReceipt(db, run.id, {
                  rawHtml,
                  sanitizedHtml: sanitizeBoardHtml(rawHtml),
                });
                layer0BrowserSmokeVerified = true;
              } else if (!verified.ok) {
                layer0HtmlSmokeError =
                  verified.errors.join('; ') || 'Layer-0 HTML browser smoke check failed';
              }
            }
          }
        } catch {
          // Leave layer0BrowserSmokeVerified=false; carrier floor / Layer 2 handles normally.
        }
      }
    }
    const escalatedAfterRepair = shouldEscalateRepairToDeep({
      db,
      rootRunId,
      runId: run.id,
      defectRepairAttempts: taskState.defect_repair_attempts,
    });
    const externalCommitmentPreapproved = isRunExternalCommitmentPreapproved(db, run.id);
    const effectiveVerifyDepth =
      brief.verify_depth === 'deep' || escalatedAfterRepair ? 'deep' : brief.verify_depth;
    currentVerifyDepthOverride = effectiveVerifyDepth;
    routeDecision = reconcileRoute({
      db,
      run: currentRun,
      criteria,
      brief,
      artifacts,
      browserSmokeVerified:
        layer0BrowserSmokeVerified && !escalatedAfterRepair && brief.verify_depth !== 'deep',
      externalCommitmentPreapproved,
      ...(effectiveVerifyDepth !== undefined ? { verifyDepthOverride: effectiveVerifyDepth } : {}),
    });
    routeDecision = getOrCreateRouteForRun(store.requireRun(run.id), criteria);
    if (
      effectiveVerifyDepth === 'deep' &&
      !routeDecision.reason_codes.includes('explicit_deep_verification')
    ) {
      routeDecision = {
        ...routeDecision,
        reason_codes: [...routeDecision.reason_codes, 'explicit_deep_verification'],
      };
    }
  };

  const inspectCurrent = async (): Promise<NormalizedInspection> => {
    input.onProgress?.({ state: 'checking', reason: 'carrier_floor' });
    const carrier = await inspectCarrierFloorStage({
      db,
      dataDir,
      run: store.requireRun(run.id),
      brief,
      routeDecision,
      artifacts,
      watchObserver: input.watchObserver,
      ...(input.browserPort ? { browserPort: input.browserPort } : {}),
    });
    if (layer0HtmlSmokeError) {
      return {
        ...carrier,
        passed: false,
        status: 'failed',
        failure_class: 'deliverable_defect',
        note: layer0HtmlSmokeError.slice(0, 400),
        acceptance_evidence: [
          ...carrier.acceptance_evidence,
          {
            check_id: 'web.browser_render_smoke',
            kind: 'browser',
            status: 'failed',
            summary_ref: layer0HtmlSmokeError.slice(0, 400),
          },
        ],
      };
    }
    if (layer0BrowserSmokeVerified && carrier.passed) {
      return {
        ...carrier,
        acceptance_evidence: [
          ...carrier.acceptance_evidence,
          {
            check_id: 'web.browser_render_smoke',
            kind: 'browser',
            status: 'passed',
            summary_ref: 'host_layer0_browser_smoke_verified',
          },
        ],
      };
    }
    return carrier;
  };

  const makeBlockedInterruptionResult = (
    interruptionRes: WorkerRunResult,
    safeKey: AcceptanceSafeSummaryKey,
    actionKind: AcceptanceAction,
    failureClassKind: FailureClass,
    extra: {
      readonly verification?: VerificationDecision | null | undefined;
      readonly verificationRefs?: readonly string[] | undefined;
      readonly resolution?: readonly string[] | undefined;
    } = {},
  ): RunAcceptancePipelineResult => {
    const handoff = buildStructuredHandoff({
      db,
      run,
      handoffId,
      agentRole,
      status: 'blocked_needs_user',
      routeDecision,
      brief,
      criteria,
      workspaceSubdir: input.workspaceSubdir,
      artifacts,
      acceptanceEvidence: allEvidence,
      failure: failureObject({
        failureClass: failureClassKind,
        safeKey,
        hint: actionKind === 'ask_user' ? 'ask_user' : undefined,
      }),
      ...(extra.resolution ? { unresolved: extra.resolution } : {}),
      taskState,
      ...(extra.verificationRefs && extra.verificationRefs.length > 0
        ? { verificationRefs: [...extra.verificationRefs] }
        : {}),
      ...(humanCheckpointRefs.length > 0 ? { checkpointRefs: humanCheckpointRefs } : {}),
      presentationContext: {
        title: runtimeSafeTitle(run),
        deliverableTitles: artifacts.map((a) => a.title),
        hasDeliverables: false,
        isInteractiveApp: isInteractiveAppRun(db, run.id, artifacts),
        userSafeNotes: [],
      },
    });
    return {
      res: interruptionRes,
      runStatus: 'completed',
      acceptanceStatus: 'not_applicable',
      handoff,
      routeDecision,
      verification: extra.verification ?? verification,
      action: actionKind,
      safeSummaryKey: safeKey,
      presentationText: '',
      deliverToChat: false,
      includeDeliverables: false,
      repaired,
      roundsDelta,
      interruption: interruptionRes,
    };
  };

  const makeCancelledResult = (): RunAcceptancePipelineResult => {
    const handoff = buildStructuredHandoff({
      db,
      run,
      handoffId,
      agentRole,
      status: 'failed',
      routeDecision,
      brief,
      criteria,
      workspaceSubdir: input.workspaceSubdir,
      artifacts: [],
      acceptanceEvidence: [],
      failure: failureObject({
        failureClass: 'worker_failed',
        safeKey: 'delivery_failed',
        hint: 'degrade',
      }),
      taskState,
      presentationContext: {
        title: runtimeSafeTitle(run),
        deliverableTitles: [],
        hasDeliverables: false,
        isInteractiveApp: false,
        userSafeNotes: [],
      },
    });
    return {
      res: { ...res, status: 'cancelled' },
      runStatus: 'failed',
      acceptanceStatus: 'failed',
      handoff,
      routeDecision,
      verification,
      action: 'degrade',
      safeSummaryKey: 'delivery_failed',
      presentationText: '',
      deliverToChat: false,
      includeDeliverables: false,
      repaired,
      roundsDelta,
    };
  };

  const isRunTerminatedOrAborted = (): boolean =>
    input.abortSignal.aborted || store.getRunById(run.id)?.status !== 'running';

  refreshLatestBrief();
  if (isRunTerminatedOrAborted()) {
    return makeCancelledResult();
  }
  if (res.status === 'completed') {
    await collectAndReconcile();
    inspection = await inspectCurrent();
    if (isRunTerminatedOrAborted()) {
      return makeCancelledResult();
    }

    const finishUnrepaired = async (params: {
      readonly failureClass: FailureClass;
      readonly inspection?: NormalizedInspection | undefined;
      readonly verification?: VerificationDecision | null | undefined;
      readonly oscillating?: boolean | undefined;
      readonly budgetExhausted?: boolean | undefined;
      readonly note?: string | undefined;
    }): Promise<void> => {
      failureClass = params.failureClass;
      allEvidence = evidenceFromInspection(params.inspection?.acceptance_evidence, allEvidence);
      if (params.oscillating) {
        failureClass = 'oscillation_detected';
        setTaskPausedReason(db, rootRunId, 'oscillation_detected', 'oscillation_detected');
        const canDeliver = artifacts.length > 0 && !isInteractiveAppRun(db, run.id, artifacts);
        showFailureState({
          failureClass: 'oscillation_detected',
          internalCode: 'ERR_ACCEPTANCE_OSCILLATION',
          action: 'degrade',
          safeKey: canDeliver ? 'degraded_delivered' : 'delivery_failed',
          status: canDeliver ? 'partial' : 'failed',
          include: canDeliver,
          acceptance: 'failed',
          unresolved: [
            '修复结果出现来回反复，已停止自动修复。',
            ...(params.note ? [params.note.slice(0, 200)] : []),
          ],
        });
        res = {
          ...res,
          status: 'failed',
          summary: runtimeSafeTitle(run),
          acceptancePassed: false,
          errorCode: 'ERR_ACCEPTANCE_OSCILLATION',
          errorMessage: params.note ?? 'repair oscillation detected',
        };
        return;
      }
      if (params.budgetExhausted) {
        failureClass = 'env_unavailable';
        failureInternalCode = 'ERR_BUDGET_EXHAUSTED';
        setTaskPausedReason(db, rootRunId, 'env_unavailable', 'env_unavailable');
        showFailureState({
          failureClass: 'env_unavailable',
          internalCode: 'ERR_BUDGET_EXHAUSTED',
          action: 'report_env_unavailable',
          safeKey: 'env_unavailable',
          status: 'blocked_needs_user',
          include: hasPendingDeliverables(),
          acceptance: 'env_unavailable',
          unresolved: [params.note ?? '任务预算已用完，无法继续验收。'],
        });
        res = {
          ...res,
          status: 'failed',
          summary: runtimeSafeTitle(run),
          acceptancePassed: false,
          errorCode: 'ERR_BUDGET_EXHAUSTED',
          errorMessage: params.note ?? 'task budget exhausted',
        };
        return;
      }
      const canDeliver = artifacts.length > 0 && !isInteractiveAppRun(db, run.id, artifacts);
      includeDeliverables = canDeliver;
      safeSummaryKey = canDeliver ? 'degraded_delivered' : 'delivery_failed';
      action = 'degrade';
      status = canDeliver ? 'partial' : 'failed';
      handoffStatusOverride = 'failed';
      acceptanceStatus = 'failed';
      failureInternalCode = 'ERR_ACCEPTANCE_FAILED';
      unresolved = [
        `${params.failureClass}:${(params.note ?? params.inspection?.note ?? 'check_failed').slice(0, 200)}`,
      ];
      res = {
        ...res,
        status: 'failed',
        summary: runtimeSafeTitle(run),
        acceptancePassed: false,
        errorCode: 'ERR_ACCEPTANCE_FAILED',
        errorMessage: params.note ?? params.inspection?.note ?? 'acceptance failed',
      };
    };

    const showFailureState = (state: {
      readonly failureClass: FailureClass;
      readonly internalCode?: string | undefined;
      readonly action: AcceptanceAction;
      readonly safeKey: AcceptanceSafeSummaryKey;
      readonly status: SubagentHandoff['status'];
      readonly include: boolean;
      readonly acceptance: RunAcceptancePipelineResult['acceptanceStatus'];
      readonly unresolved: readonly string[];
    }): void => {
      failureClass = state.failureClass;
      if (state.internalCode) failureInternalCode = state.internalCode;
      action = state.action;
      safeSummaryKey = state.safeKey;
      status = state.status;
      handoffStatusOverride = 'failed';
      includeDeliverables = state.include;
      acceptanceStatus = state.acceptance;
      unresolved = [...state.unresolved];
    };

    const finishRepairFailure = async (repairRes: WorkerRunResult): Promise<boolean> => {
      // Returns true when the pipeline should stop with this state (early return handled).
      res = repairRes;
      if (isRunTerminatedOrAborted()) {
        res = { ...res, status: 'cancelled' };
        repairAbortedResult = makeCancelledResult();
        return true;
      }
      if (res.status === 'interrupted') {
        repairAbortedResult = makeBlockedInterruptionResult(
          res,
          'approval_required',
          'ask_user',
          'approval_required',
          { verification, verificationRefs },
        );
        return true;
      }
      if (res.status === 'cancelled') {
        repairAbortedResult = makeCancelledResult();
        return true;
      }
      if (res.status !== 'completed') {
        failureClass = classifyWorkerFailure(res);
        if (failureClass === 'billing_quota') {
          setTaskPausedReason(db, rootRunId, 'billing_quota', failureClass);
          showFailureState({
            failureClass,
            internalCode: res.errorCode ?? 'ERR_BILLING_QUOTA',
            action: 'pause_billing',
            safeKey: 'billing_pause',
            status: 'blocked_needs_user',
            include: false,
            acceptance: 'failed',
            unresolved: [],
          });
        } else if (failureClass === 'approval_required') {
          showFailureState({
            failureClass,
            internalCode: res.errorCode,
            action: 'ask_user',
            safeKey: 'approval_required',
            status: 'blocked_needs_user',
            include: false,
            acceptance: 'failed',
            unresolved: [],
          });
        } else if (failureClass === 'needs_user_decision') {
          showFailureState({
            failureClass,
            internalCode: res.errorCode,
            action: 'ask_user',
            safeKey: 'needs_user_decision',
            status: 'blocked_needs_user',
            include: false,
            acceptance: 'failed',
            unresolved: [],
          });
        } else if (failureClass === 'env_unavailable') {
          setTaskPausedReason(db, rootRunId, 'env_unavailable', failureClass);
          showFailureState({
            failureClass,
            internalCode: res.errorCode,
            action: 'report_env_unavailable',
            safeKey: 'env_unavailable',
            status: 'blocked_needs_user',
            include: hasPendingDeliverables(),
            acceptance: 'env_unavailable',
            unresolved: [res.errorMessage ?? '验证环境不可用。'].slice(0, 2),
          });
        } else if (failureClass === 'transient_provider' || failureClass === 'infra_error') {
          showFailureState({
            failureClass,
            internalCode: res.errorCode,
            action: 'report_env_unavailable',
            safeKey: 'env_unavailable',
            status: 'blocked_needs_user',
            include: hasPendingDeliverables(),
            acceptance: 'env_unavailable',
            unresolved: [res.errorMessage ?? '基础设施暂时不可用。'].slice(0, 2),
          });
        } else {
          const canDeliver = artifacts.length > 0 && !isInteractiveAppRun(db, run.id, artifacts);
          includeDeliverables = canDeliver;
          safeSummaryKey = canDeliver ? 'degraded_delivered' : 'delivery_failed';
          action = 'degrade';
          status = canDeliver ? 'partial' : 'failed';
          handoffStatusOverride = 'failed';
          acceptanceStatus = 'failed';
          failureInternalCode = res.errorCode ?? undefined;
          unresolved = [res.errorMessage ?? res.summary].filter(Boolean).slice(0, 4);
        }
        res = { ...res, status: 'failed' };
        return true;
      }
      input.persistSummary(res.summary);
      refreshLatestBrief();
      await collectAndReconcile();
      inspection = await inspectCurrent();
      if (isRunTerminatedOrAborted()) {
        res = { ...res, status: 'cancelled' };
        repairAbortedResult = makeCancelledResult();
        return true;
      }
      return false;
    };

    let done = false;
    while (!done && res.status === 'completed') {
      if (inspection.status === 'unavailable') {
        allEvidence = evidenceFromInspection(inspection.acceptance_evidence, allEvidence);
        failureClass = 'env_unavailable';
        failureInternalCode = 'ERR_CHECK_UNAVAILABLE';
        action = 'report_env_unavailable';
        safeSummaryKey = 'env_unavailable';
        status = 'blocked_needs_user';
        includeDeliverables = hasPendingDeliverables();
        acceptanceStatus = 'env_unavailable';
        handoffStatusOverride = 'failed';
        unresolved = [inspection.note.slice(0, 200)];
        res = {
          ...res,
          status: 'failed',
          summary: runtimeSafeTitle(run),
          acceptancePassed: false,
          errorCode: 'ERR_CHECK_UNAVAILABLE',
          errorMessage: inspection.note,
        };
        done = true;
        break;
      }

      if (inspection.status === 'failed') {
        failureClass =
          inspection.failure_class === 'missing_artifact'
            ? 'missing_artifact'
            : 'deliverable_defect';
        allEvidence = evidenceFromInspection(inspection.acceptance_evidence, allEvidence);
        setRunRepairPhase(db, run.id, run.timeout_ms);
        const repairOutcome = await runReservedDefectRepair({
          db,
          store,
          run,
          rootRunId,
          handoffId,
          adapterKind: input.adapterKind,
          taskState,
          failureClass,
          fingerprints: failureFingerprintSet({ inspection }),
          inspection,
          abortSignal: input.abortSignal,
          executeAttempt: runOneAttempt,
          ...(input.onProgress ? { onProgress: input.onProgress } : {}),
          persistAcceptanceDecision,
        });
        taskState = repairOutcome.taskState;
        if (isRunTerminatedOrAborted() || repairOutcome.reason === 'run_not_running') {
          repairAbortedResult = makeCancelledResult();
          done = true;
          break;
        }
        setRunAcceptancePhase(db, run.id, {
          phase: 'acceptance',
          started_at: new Date().toISOString(),
          budget_ms: ACCEPTANCE_PHASE_BUDGET_MS,
        });
        if (!repairOutcome.reserved) {
          if (repairOutcome.oscillating) {
            await finishUnrepaired({
              failureClass: 'oscillation_detected',
              inspection,
              oscillating: true,
              note: repairOutcome.oscillationReason ?? inspection.note,
            });
          } else if (repairOutcome.reason === 'budget_exhausted') {
            await finishUnrepaired({
              failureClass: 'env_unavailable',
              inspection,
              budgetExhausted: true,
              note: inspection.note,
            });
          } else {
            await finishUnrepaired({
              failureClass,
              inspection,
              note: inspection.note,
            });
          }
          done = true;
          break;
        }
        repaired = true;
        if (await finishRepairFailure(repairOutcome.repairRes!)) {
          done = true;
          break;
        }
        continue;
      }

      // Carrier floor passed (or not applicable): route-specific acceptance.
      failureClass = null;
      failureInternalCode = undefined;
      unresolved = [];
      status = 'completed';
      handoffStatusOverride = 'completed';
      allEvidence = evidenceFromInspection(inspection.acceptance_evidence, allEvidence);
      acceptedRoute =
        routeDecision.route === 'independent_eval'
          ? 'independent_eval'
          : routeDecision.route === 'surface_only'
            ? 'surface_only'
            : 'none';

      if (routeDecision.route === 'none') {
        acceptanceStatus = 'unknown';
        machineAccepted = true;
        done = true;
        break;
      }

      if (routeDecision.route === 'surface_only') {
        machineAccepted = true;
        acceptanceStatus = routeDecision.reason_codes.includes('verified_single_html_fast_track')
          ? 'verified_pass'
          : 'surface_only_unverified';
        done = true;
        break;
      }

      // independent_eval: Clean-Room Evaluator (with repair loop on needs_fix/reject).
      input.onProgress?.({ state: 'checking', reason: 'evaluator' });
      const humanCriteriaSet = new Set(
        (brief.human_judgment_criteria ?? []).map((criterion) => String(criterion).trim()),
      );
      const styleNotesSet = new Set((brief.style_notes ?? []).map((note) => String(note).trim()));
      const objectiveCriteria = criteria.filter(
        (criterion) =>
          !humanCriteriaSet.has(criterion.trim()) && !styleNotesSet.has(criterion.trim()),
      );
      const snapshotDigest = artifactSnapshotDigest(artifacts);
      const cachedPass = parseRunContextJson<MachinePassCacheRecord>(
        db,
        run.id,
        MACHINE_PASS_CACHE_KEY,
      );
      const cachedPassPersisted =
        cachedPass?.decision?.verdict === 'pass'
          ? (db
              .prepare(
                'SELECT verdict FROM verification_decisions WHERE verification_id = ? AND run_id = ?',
              )
              .get(cachedPass.decision.verification_id, run.id) as
              { verdict?: string | undefined } | undefined)
          : undefined;
      const canReuseMachinePass =
        cachedPass !== null &&
        cachedPassPersisted?.verdict === 'pass' &&
        cachedPass.digest === snapshotDigest &&
        cachedPass.route === routeDecision.route &&
        cachedPass.ruleId === routeDecision.matched_rule_id &&
        cachedPass.briefVersion === (currentRun.brief_version ?? 1) &&
        JSON.stringify(cachedPass.criteria) === JSON.stringify(objectiveCriteria);
      if (canReuseMachinePass && cachedPass) {
        verification = cachedPass.decision;
        verificationRefs = [verification.verification_id];
        allEvidence = mergeVerificationEvidence(allEvidence, verification);
        machineAccepted = true;
        acceptedRoute = 'independent_eval';
        acceptanceStatus = 'verified_pass';
        action = 'deliver';
        done = true;
        break;
      }
      const taskMeta = parseRunContextJson<Record<string, unknown>>(db, run.id, 'task_meta');
      const goal =
        typeof taskMeta?.['intent'] === 'string' && taskMeta['intent'].trim()
          ? String(taskMeta['intent'])
          : run.title;
      const evalOutcome = await runCleanRoomEvaluator({
        db,
        dataDir,
        store,
        gateway: input.gateway,
        subjectRun: run,
        handoffId,
        goal: goal.slice(0, 1800),
        criteria: objectiveCriteria,
        artifacts,
        carrierEvidence: allEvidence,
        verificationRoute: routeDecision.route,
        routeDecision,
        brief,
        ...(currentVerifyDepthOverride !== undefined
          ? { verifyDepthOverride: currentVerifyDepthOverride }
          : {}),
        workspaceSubdir: input.workspaceSubdir,
        attempt: taskState.defect_repair_attempts,
        threadId: run.thread_id,
        traceId: run.trace_id,
        abortSignal: input.abortSignal,
        ...(input.sandboxClient ? { sandboxClient: input.sandboxClient } : {}),
        ...(input.sandboxImage ? { sandboxImage: input.sandboxImage } : {}),
        ...(input.browserPort ? { browserPort: input.browserPort } : {}),
        ...(input.approvalGate ? { approvalGate: input.approvalGate } : {}),
      });
      // If the subject run was terminated externally (e.g. cancelled/watchdog) while the
      // evaluator was running, bail out cleanly before mutating acceptance state or presenting.
      if (isRunTerminatedOrAborted()) {
        repairAbortedResult = makeCancelledResult();
        done = true;
        break;
      }
      verification = evalOutcome.decision;
      verificationRefs = [verification.verification_id];
      allEvidence = mergeVerificationEvidence(allEvidence, verification);

      if (verification.verdict === 'pass') {
        writeRunContextJsonValue(db, run.id, MACHINE_PASS_CACHE_KEY, {
          digest: snapshotDigest,
          route: routeDecision.route,
          ruleId: routeDecision.matched_rule_id,
          briefVersion: currentRun.brief_version ?? 1,
          criteria: objectiveCriteria,
          decision: verification,
        } satisfies MachinePassCacheRecord);
        machineAccepted = true;
        acceptedRoute = 'independent_eval';
        acceptanceStatus = 'verified_pass';
        action = 'deliver';
        done = true;
        break;
      }

      if (verification.verdict === 'unavailable') {
        const reasonText = [
          ...verification.reasons,
          evalOutcome.errorMessage ?? '',
          evalOutcome.errorCode ?? '',
        ].join(' ');
        if (isBillingReasonText(reasonText)) {
          failureClass = 'billing_quota';
          failureInternalCode = 'ERR_BILLING_QUOTA';
          setTaskPausedReason(db, rootRunId, 'billing_quota', 'billing_quota');
          showFailureState({
            failureClass,
            internalCode: failureInternalCode,
            action: 'pause_billing',
            safeKey: 'billing_pause',
            status: 'blocked_needs_user',
            include: false,
            acceptance: 'failed',
            unresolved: verification.reasons.slice(0, 8),
          });
        } else if (evalOutcome.errorCode === 'ERR_EVALUATOR_FUSE_TRIGGERED') {
          setTaskPausedReason(db, rootRunId, 'oscillation_detected', 'oscillation_detected');
          showFailureState({
            failureClass: 'oscillation_detected',
            internalCode: evalOutcome.errorCode,
            action: 'degrade',
            safeKey: 'delivery_failed',
            status: 'failed',
            include: artifacts.length > 0 && !isInteractiveAppRun(db, run.id, artifacts),
            acceptance: 'failed',
            unresolved: verification.reasons.slice(0, 8),
          });
        } else if (evalOutcome.errorCode === 'ERR_EVALUATOR_BUDGET_CHECKPOINT') {
          // Preserve the completed finish deliverables so the budget-checkpoint resume runs
          // acceptance only (no redundant worker model turn) once the user adds budget.
          clearRunContextValue(db, run.id, 'active_attempt_idempotency_key');
          writeRunContextJsonValue(
            db,
            run.id,
            ACCEPTANCE_BUDGET_RESUME_DELIVERABLES_KEY,
            res.artifacts,
          );
          setTaskPausedReason(db, rootRunId, 'budget_checkpoint', 'budget_checkpoint');
          showFailureState({
            failureClass: 'budget_checkpoint',
            internalCode: evalOutcome.errorCode,
            action: 'pause_budget',
            safeKey: 'budget_checkpoint',
            status: 'blocked_needs_user',
            include: false,
            acceptance: 'env_unavailable',
            unresolved: verification.reasons.slice(0, 8),
          });
        } else if (evalOutcome.errorCode === 'ERR_EVALUATOR_HARD_BUDGET') {
          setTaskPausedReason(db, rootRunId, 'env_unavailable', 'env_unavailable');
          showFailureState({
            failureClass: 'env_unavailable',
            internalCode: evalOutcome.errorCode,
            action: 'report_env_unavailable',
            safeKey: 'env_unavailable',
            status: 'blocked_needs_user',
            include: hasPendingDeliverables(),
            acceptance: 'env_unavailable',
            unresolved: verification.reasons.slice(0, 8),
          });
        } else {
          setTaskPausedReason(db, rootRunId, 'env_unavailable', 'env_unavailable');
          showFailureState({
            failureClass: 'env_unavailable',
            internalCode: 'ERR_EVALUATOR_UNAVAILABLE',
            action: 'report_env_unavailable',
            safeKey: 'env_unavailable',
            status: 'blocked_needs_user',
            include: hasPendingDeliverables(),
            acceptance: 'env_unavailable',
            unresolved: verification.reasons.slice(0, 8),
          });
        }
        res = {
          ...res,
          status: 'failed',
          acceptancePassed: false,
          errorCode: evalOutcome.errorCode ?? 'ERR_EVALUATOR_UNAVAILABLE',
          errorMessage:
            verification.reasons[0] ?? evalOutcome.errorMessage ?? 'Evaluator unavailable.',
        };
        done = true;
        break;
      }

      // needs_fix / reject → defect repair under cost hard gate + fuses.
      failureClass = 'deliverable_defect';
      setRunRepairPhase(db, run.id, run.timeout_ms);
      const repairOutcome = await runReservedDefectRepair({
        db,
        store,
        run,
        rootRunId,
        handoffId,
        adapterKind: input.adapterKind,
        taskState,
        failureClass,
        fingerprints: failureFingerprintSet({ verification }),
        verification,
        abortSignal: input.abortSignal,
        executeAttempt: runOneAttempt,
        ...(input.onProgress ? { onProgress: input.onProgress } : {}),
        persistAcceptanceDecision,
      });
      taskState = repairOutcome.taskState;
      if (isRunTerminatedOrAborted() || repairOutcome.reason === 'run_not_running') {
        repairAbortedResult = makeCancelledResult();
        done = true;
        break;
      }
      setRunAcceptancePhase(db, run.id, {
        phase: 'acceptance',
        started_at: new Date().toISOString(),
        budget_ms: ACCEPTANCE_PHASE_BUDGET_MS,
      });
      if (!repairOutcome.reserved) {
        if (repairOutcome.oscillating) {
          setTaskPausedReason(db, rootRunId, 'oscillation_detected', 'oscillation_detected');
          const canDeliver = artifacts.length > 0 && !isInteractiveAppRun(db, run.id, artifacts);
          showFailureState({
            failureClass: 'oscillation_detected',
            internalCode: 'ERR_ACCEPTANCE_OSCILLATION',
            action: 'degrade',
            safeKey: canDeliver ? 'degraded_delivered' : 'delivery_failed',
            status: canDeliver ? 'partial' : 'failed',
            include: canDeliver,
            acceptance: 'failed',
            unresolved: [
              ...verification.required_changes.slice(0, 4),
              ...verification.reasons.slice(0, 4),
            ],
          });
        } else if (repairOutcome.reason === 'budget_exhausted') {
          setTaskPausedReason(db, rootRunId, 'env_unavailable', 'env_unavailable');
          showFailureState({
            failureClass: 'env_unavailable',
            internalCode: 'ERR_BUDGET_EXHAUSTED',
            action: 'report_env_unavailable',
            safeKey: 'env_unavailable',
            status: 'blocked_needs_user',
            include: hasPendingDeliverables(),
            acceptance: 'env_unavailable',
            unresolved: verification.reasons.slice(0, 8),
          });
        } else {
          const canDeliver = artifacts.length > 0 && !isInteractiveAppRun(db, run.id, artifacts);
          showFailureState({
            failureClass: 'deliverable_defect',
            internalCode: 'ERR_ACCEPTANCE_FAILED',
            action: 'degrade',
            safeKey: canDeliver ? 'degraded_delivered' : 'delivery_failed',
            status: canDeliver ? 'partial' : 'failed',
            include: canDeliver,
            acceptance: 'failed',
            unresolved: [
              ...verification.required_changes.slice(0, 8),
              ...verification.reasons.slice(0, 4),
            ],
          });
        }
        res = {
          ...res,
          status: 'failed',
          summary: runtimeSafeTitle(run),
          acceptancePassed: false,
          errorCode: 'ERR_ACCEPTANCE_FAILED',
          errorMessage: verification.reasons[0] ?? 'evaluator rejected deliverable',
        };
        done = true;
        break;
      }
      repaired = true;
      if (await finishRepairFailure(repairOutcome.repairRes!)) {
        done = true;
        break;
      }
    }

    if (repairAbortedResult) return repairAbortedResult;
    if (isRunTerminatedOrAborted()) return makeCancelledResult();

    if (res.status === 'completed' && machineAccepted) {
      // Orthogonal human gate only after Layer 0 + machine evaluator succeeded.
      const humanGate = resolveHumanDeliveryGate({
        db,
        run,
        brief,
        routeDecision,
        artifacts,
        allEvidence,
        workspaceSubdir: input.workspaceSubdir,
      });
      if (humanGate.kind === 'suspend' && humanGate.request) {
        clearRunContextValue(db, run.id, 'active_attempt_idempotency_key');
        // Preserve the exact finish deliverables across the human gate so a clean approval can
        // replay the verified snapshot without a redundant worker model turn.
        writeRunContextJsonValue(
          db,
          run.id,
          ACCEPTANCE_PENDING_GATE_DELIVERABLES_KEY,
          res.artifacts,
        );
        const interruptionRes: WorkerRunResult = {
          status: 'interrupted',
          summary: res.summary,
          artifacts: res.artifacts,
          acceptancePassed: false,
          interruption: {
            awaiting: 'checkpoint',
            checkpoint_request: humanGate.request,
          },
        };
        return makeBlockedInterruptionResult(
          interruptionRes,
          'needs_user_decision',
          'ask_user',
          'needs_user_decision',
          { verification, verificationRefs },
        );
      }
      const appendAutoPassAudit = (
        autoKeys: readonly string[],
        approvedIds: readonly string[],
      ): void => {
        const decisionFingerprint = sha256Hex(
          [
            run.id,
            routeDecision.route,
            routeDecision.matched_rule_id ?? '',
            [...autoKeys].sort().join(','),
            [...approvedIds].sort().join(','),
          ].join('|'),
        ).slice(0, 16);
        const existing = db
          .prepare(
            `SELECT 1 AS present FROM audit_logs
             WHERE action = 'checkpoint.auto_passed' AND target_ref = ?
               AND json_valid(metadata_json)
               AND json_extract(metadata_json, '$.decision_fingerprint') = ?
             LIMIT 1`,
          )
          .get(run.id, decisionFingerprint);
        if (existing) return;
        appendAuditLog(db, {
          actor: 'policy:local_human_gate',
          plane: 'orchestrator',
          action: 'checkpoint.auto_passed',
          targetRef: run.id,
          metadata: {
            checkpoint_keys: autoKeys,
            approved_checkpoint_ids: approvedIds,
            route: routeDecision.route,
            reason: 'local_no_human_judgment',
            decision_fingerprint: decisionFingerprint,
          },
        });
      };
      if (humanGate.kind === 'auto_approved') {
        const approvedIds =
          humanGate.approvedCheckpointIds ??
          (humanGate.checkpointId ? [humanGate.checkpointId] : []);
        for (const id of approvedIds) {
          if (!humanCheckpointRefs.includes(id)) humanCheckpointRefs.push(id);
        }
        appendAutoPassAudit(humanGate.autoApprovedKeys ?? [], approvedIds);
        if (approvedIds.length > 0) {
          const primaryApprovedId = humanGate.checkpointId ?? approvedIds[approvedIds.length - 1]!;
          allEvidence = [
            ...allEvidence.filter((entry) => entry.kind !== 'human'),
            {
              check_id: 'human.checkpoint',
              kind: 'human',
              status: 'passed',
              summary_ref: 'human_checkpoint_approved',
              evidence_ref: primaryApprovedId,
            },
          ];
        } else {
          allEvidence = [
            ...allEvidence.filter((entry) => entry.kind !== 'human'),
            {
              check_id: 'human.checkpoint',
              kind: 'human',
              status: 'not_applicable',
              summary_ref: 'local_no_human_judgment',
            },
          ];
        }
      } else if (humanGate.kind === 'satisfied') {
        const approvedIds =
          humanGate.approvedCheckpointIds ??
          (humanGate.checkpointId ? [humanGate.checkpointId] : []);
        for (const id of approvedIds) {
          if (!humanCheckpointRefs.includes(id)) humanCheckpointRefs.push(id);
        }
        const autoKeys = humanGate.autoApprovedKeys ?? [];
        if (autoKeys.length > 0) appendAutoPassAudit(autoKeys, approvedIds);
        const primaryApprovedId = humanGate.checkpointId ?? approvedIds[approvedIds.length - 1];
        if (primaryApprovedId) {
          allEvidence = [
            ...allEvidence.filter((entry) => entry.kind !== 'human'),
            {
              check_id: 'human.checkpoint',
              kind: 'human',
              status: 'passed',
              summary_ref: 'human_checkpoint_approved',
              evidence_ref: primaryApprovedId,
            },
          ];
        }
      }
      allEvidence = evidenceFromInspection(inspection.acceptance_evidence, allEvidence);
      const hasBoardDeliverables = runTreeHasBoardDeliverables(db, run.id);
      const interactive = isInteractiveAppRun(db, run.id, artifacts) || hasBoardDeliverables;
      const warning = hasStaticFallbackEvidence(allEvidence);
      includeDeliverables = artifacts.length > 0 || hasBoardDeliverables;
      status = 'completed';
      handoffStatusOverride = 'completed';
      if (acceptedRoute === 'none') {
        acceptanceStatus = 'unknown';
        safeSummaryKey = interactive ? 'delivered_interactive_app' : 'delivered';
        action = 'deliver';
      } else if (acceptedRoute === 'surface_only') {
        const verifiedSingleHtml = routeDecision.reason_codes.includes(
          'verified_single_html_fast_track',
        );
        acceptanceStatus = verifiedSingleHtml ? 'verified_pass' : 'surface_only_unverified';
        safeSummaryKey = verifiedSingleHtml
          ? interactive
            ? 'delivered_interactive_app'
            : 'delivered'
          : 'surface_only_unverified';
        action = 'deliver';
      } else {
        acceptanceStatus = 'verified_pass';
        safeSummaryKey = repaired
          ? 'repaired_delivered'
          : warning
            ? 'delivered_with_warning'
            : interactive
              ? 'delivered_interactive_app'
              : 'delivered';
        action = 'deliver';
      }

      const hasDeliverablesForPresentation =
        includeDeliverables && (artifacts.length > 0 || hasBoardDeliverables);
      const userSafeNotes = safeUserNotes({ evidence: allEvidence, isReminder });
      const handoff = buildStructuredHandoff({
        db,
        run,
        handoffId,
        agentRole,
        status,
        routeDecision,
        brief,
        criteria,
        workspaceSubdir: input.workspaceSubdir,
        artifacts,
        acceptanceEvidence: allEvidence,
        ...(failureClass
          ? {
              failure: failureObject({
                failureClass,
                ...(failureInternalCode ? { internalCode: failureInternalCode } : {}),
                safeKey: safeSummaryKey,
              }),
            }
          : {}),
        unresolved,
        taskState,
        ...(verificationRefs.length > 0 ? { verificationRefs } : {}),
        ...(humanCheckpointRefs.length > 0 ? { checkpointRefs: humanCheckpointRefs } : {}),
        presentationContext: {
          title: runtimeSafeTitle(run),
          deliverableTitles: artifacts.map((a) => a.title),
          hasDeliverables: hasDeliverablesForPresentation,
          isInteractiveApp: interactive,
          userSafeNotes,
        },
      });
      writeRunContextJsonValue(db, run.id, 'handoff_internal_report', {
        summary: res.summary.slice(0, 4000),
        error_code: res.errorCode ?? null,
        error_message: res.errorMessage?.slice(0, 1000) ?? null,
        verification_id: verification?.verification_id ?? null,
        acceptance_state: acceptanceStatus,
      });
      const presented = await presentStructuredOutcome({
        db,
        run,
        agentRole,
        handoffId,
        handoff,
        routeDecision,
        verification,
        action,
        safeSummaryKey,
        includeDeliverables,
        fallbackTitle: runtimeSafeTitle(run),
        hasDeliverables: hasDeliverablesForPresentation,
        isInteractiveApp: interactive,
        isRoutine: input.isRoutine,
        isReminder: false,
        ...(input.onPresentation ? { onPresentation: input.onPresentation } : {}),
        canPresentViaMain,
        canPostWithoutMain,
        silentNoReply:
          input.isRoutine &&
          res.status === 'completed' &&
          acceptedRoute === 'none' &&
          acceptanceStatus === 'unknown' &&
          artifacts.length === 0 &&
          (brief.deliverable_count ?? 0) === 0 &&
          !brief.artifact_kind &&
          !(brief.artifact_kinds && brief.artifact_kinds.length > 0) &&
          /^\s*\[NO_REPLY\]/i.test(res.summary),
        taskState,
        rootRunId,
        messageRunId: rootWorker ? run.id : null,
        runEnvelopeStatus: (handoffStatusOverride as string) === 'failed' ? 'failed' : 'completed',
        acceptanceEnvelope:
          (acceptanceStatus as string) === 'failed' ||
          (acceptanceStatus as string) === 'env_unavailable'
            ? 'failed'
            : 'passed',
        nowIso: new Date().toISOString(),
      });
      const resNow = res as WorkerRunResult;
      const finalAcceptance: RunAcceptancePipelineResult['acceptanceStatus'] =
        acceptanceStatus === 'verified_pass' || acceptanceStatus === 'surface_only_unverified'
          ? resNow.status === 'completed' && presented.action === 'deliver'
            ? acceptanceStatus
            : 'failed'
          : (acceptanceStatus as string) === 'failed' ||
              (acceptanceStatus as string) === 'env_unavailable'
            ? (acceptanceStatus as RunAcceptancePipelineResult['acceptanceStatus'])
            : 'unknown';
      return {
        res:
          resNow.status === 'failed' ? { ...resNow, summary: presented.presentationText } : resNow,
        runStatus:
          resNow.status === 'failed' ||
          presented.action === 'degrade' ||
          finalAcceptance === 'failed'
            ? 'failed'
            : 'completed',
        acceptanceStatus: finalAcceptance,
        handoff,
        routeDecision,
        verification,
        action: presented.action,
        safeSummaryKey: presented.safeSummaryKey,
        presentationText: presented.presentationText,
        deliverToChat: rootWorker && presented.deliverToChat,
        includeDeliverables: presented.includeDeliverables,
        repaired,
        roundsDelta,
        ...(presented.errorState ? { errorState: presented.errorState } : {}),
      };
    }

    // Completed-branch failure (carrier/evaluator/repair) or repair worker failure.
    if (res.status === 'completed') {
      // Should not happen: machine success handled above, failure path sets res failed. Fail closed.
      showFailureState({
        failureClass: failureClass ?? 'worker_failed',
        internalCode: failureInternalCode,
        action: 'degrade',
        safeKey: 'delivery_failed',
        status: 'failed',
        include: false,
        acceptance: 'failed',
        unresolved,
      });
      res = {
        ...res,
        status: 'failed',
        acceptancePassed: false,
        errorCode: res.errorCode ?? 'ERR_ACCEPTANCE_FAILED',
      };
    }
    const failedArtifacts =
      artifacts.length > 0
        ? artifacts
        : collectArtifacts({
            db,
            dataDir,
            runId: run.id,
            workspaceSubdir: input.workspaceSubdir,
            resArtifacts: res.artifacts,
            includeTree: false,
            adapterKind: input.adapterKind,
          });
    const hasBoardDeliverables = runTreeHasBoardDeliverables(db, run.id);
    const pendingDeliverableIncluded =
      includeDeliverables && (failedArtifacts.length > 0 || hasBoardDeliverables);
    const interactiveFailed =
      isInteractiveAppRun(db, run.id, failedArtifacts) || hasBoardDeliverables;
    const effectiveFailureClass = failureClass ?? 'worker_failed';
    const failedHandoff = buildStructuredHandoff({
      db,
      run,
      handoffId,
      agentRole,
      status,
      routeDecision,
      brief,
      criteria,
      workspaceSubdir: input.workspaceSubdir,
      artifacts: failedArtifacts,
      acceptanceEvidence: allEvidence,
      failure: failureObject({
        failureClass: effectiveFailureClass,
        ...(failureInternalCode ? { internalCode: failureInternalCode } : {}),
        safeKey: safeSummaryKey,
        ...(effectiveFailureClass === 'deliverable_defect' ||
        effectiveFailureClass === 'missing_artifact'
          ? {
              hint:
                (status as string) === 'partial' || (status as string) === 'failed'
                  ? 'degrade'
                  : 'repair',
            }
          : {}),
      }),
      unresolved,
      taskState,
      ...(verificationRefs.length > 0 ? { verificationRefs } : {}),
      ...(humanCheckpointRefs.length > 0 ? { checkpointRefs: humanCheckpointRefs } : {}),
      presentationContext: {
        title: runtimeSafeTitle(run),
        deliverableTitles: failedArtifacts.map((a) => a.title),
        hasDeliverables: pendingDeliverableIncluded,
        isInteractiveApp: interactiveFailed,
        userSafeNotes: [],
      },
    });
    writeRunContextJsonValue(db, run.id, 'handoff_internal_report', {
      summary: res.summary.slice(0, 4000),
      error_code: res.errorCode ?? null,
      error_message: res.errorMessage?.slice(0, 1000) ?? null,
      verification_id: verification?.verification_id ?? null,
      acceptance_state: acceptanceStatus,
    });
    const failedPresented = await presentStructuredOutcome({
      db,
      run,
      agentRole,
      handoffId,
      handoff: failedHandoff,
      routeDecision,
      verification,
      action,
      safeSummaryKey,
      includeDeliverables: pendingDeliverableIncluded,
      fallbackTitle: runtimeSafeTitle(run),
      hasDeliverables: pendingDeliverableIncluded,
      isInteractiveApp: interactiveFailed,
      isRoutine: input.isRoutine,
      isReminder: false,
      ...(input.onPresentation ? { onPresentation: input.onPresentation } : {}),
      canPresentViaMain,
      canPostWithoutMain,
      taskState,
      rootRunId,
      messageRunId: rootWorker ? run.id : null,
      runEnvelopeStatus:
        (handoffStatusOverride as string) === 'blocked_needs_user' ? 'completed' : 'failed',
      acceptanceEnvelope: 'failed',
      nowIso: new Date().toISOString(),
    });
    return {
      res: { ...res, summary: failedPresented.presentationText },
      runStatus:
        (handoffStatusOverride as string) === 'blocked_needs_user' ? 'completed' : 'failed',
      acceptanceStatus:
        (acceptanceStatus as string) === 'env_unavailable' ? 'env_unavailable' : 'failed',
      handoff: failedHandoff,
      routeDecision,
      verification,
      action: failedPresented.action,
      safeSummaryKey: failedPresented.safeSummaryKey,
      presentationText: failedPresented.presentationText,
      deliverToChat: rootWorker && failedPresented.deliverToChat,
      includeDeliverables: failedPresented.includeDeliverables,
      repaired,
      roundsDelta,
      ...(failedPresented.errorState ? { errorState: failedPresented.errorState } : {}),
    };
  }

  // Initial result was failed/cancelled/interrupted (non-completed path).
  if (res.status === 'cancelled' || isRunTerminatedOrAborted()) {
    return makeCancelledResult();
  }
  if (res.status === 'interrupted') {
    return makeBlockedInterruptionResult(res, 'approval_required', 'ask_user', 'approval_required');
  }

  failureClass = classifyWorkerFailure(res);
  // Worker/infra failure: single silent retry (WORKER_FAILURE_RETRY_MAX=1), separate from
  // defect repair and counted in `infra_retries`.
  const workerRetryReservation =
    failureClass === 'worker_failed' &&
    !input.abortSignal.aborted &&
    input.adapterKind === 'builtin'
      ? reserveInfraRetry(db, rootRunId, run.id, failureClass)
      : null;
  if (workerRetryReservation) {
    taskState = workerRetryReservation.state;
    input.onProgress?.({ state: 'working', reason: 'worker_retry' });
    setRunRepairPhase(db, run.id, run.timeout_ms);
    const retryRes = await runOneAttempt({ idempotencyKey: workerRetryReservation.key });
    if (isRunTerminatedOrAborted()) {
      return makeCancelledResult();
    }
    setRunAcceptancePhase(db, run.id, {
      phase: 'acceptance',
      started_at: new Date().toISOString(),
      budget_ms: ACCEPTANCE_PHASE_BUDGET_MS,
    });
    if (retryRes.status === 'interrupted') {
      return makeBlockedInterruptionResult(
        retryRes,
        'approval_required',
        'ask_user',
        'approval_required',
      );
    }
    if (retryRes.status === 'completed') {
      res = retryRes;
      input.persistSummary(res.summary);
      const nested = await runWorkerAcceptancePipeline({ ...input, res });
      return { ...nested, roundsDelta: roundsDelta + nested.roundsDelta };
    }
    res = retryRes;
    failureClass = classifyWorkerFailure(res);
  }

  if (failureClass === 'billing_quota') {
    setTaskPausedReason(db, rootRunId, 'billing_quota', failureClass);
    action = 'pause_billing';
    safeSummaryKey = 'billing_pause';
    status = 'blocked_needs_user';
    handoffStatusOverride = 'blocked_needs_user';
    acceptanceStatus = 'failed';
  } else if (failureClass === 'approval_required') {
    action = 'ask_user';
    safeSummaryKey = 'approval_required';
    status = 'blocked_needs_user';
    handoffStatusOverride = 'blocked_needs_user';
    acceptanceStatus = 'failed';
  } else if (failureClass === 'needs_user_decision') {
    action = 'ask_user';
    safeSummaryKey = 'needs_user_decision';
    status = 'blocked_needs_user';
    handoffStatusOverride = 'blocked_needs_user';
    acceptanceStatus = 'failed';
  } else if (failureClass === 'env_unavailable' || failureClass === 'transient_provider') {
    setTaskPausedReason(db, rootRunId, 'env_unavailable', failureClass);
    action = 'report_env_unavailable';
    safeSummaryKey = 'env_unavailable';
    status = 'blocked_needs_user';
    handoffStatusOverride = 'blocked_needs_user';
    acceptanceStatus = 'env_unavailable';
  } else {
    action = failureActionFor(failureClass);
    safeSummaryKey = mapFailureToSafeKey(failureClass);
    status = failureClass === 'worker_failed' ? 'failed' : 'blocked_needs_user';
    handoffStatusOverride = status === 'failed' ? 'failed' : 'blocked_needs_user';
    acceptanceStatus = 'failed';
  }
  failureInternalCode = res.errorCode ?? undefined;
  const failedArtifacts = collectArtifacts({
    db,
    dataDir,
    runId: run.id,
    workspaceSubdir: input.workspaceSubdir,
    resArtifacts: res.artifacts,
    includeTree: false,
    adapterKind: input.adapterKind,
  });
  const earlyHasBoardDeliverables = runTreeHasBoardDeliverables(db, run.id);
  const earlyPendingDeliverableIncluded =
    acceptanceStatus === 'env_unavailable' &&
    (failedArtifacts.length > 0 || earlyHasBoardDeliverables);
  const interactiveFailed =
    isInteractiveAppRun(db, run.id, failedArtifacts) || earlyHasBoardDeliverables;
  const failedHandoff = buildStructuredHandoff({
    db,
    run,
    handoffId,
    agentRole,
    status,
    routeDecision,
    brief,
    criteria,
    workspaceSubdir: input.workspaceSubdir,
    artifacts: failedArtifacts,
    acceptanceEvidence: [],
    failure: failureObject({
      failureClass,
      ...(failureInternalCode ? { internalCode: failureInternalCode } : {}),
      safeKey: safeSummaryKey,
      hint: failureClass === 'worker_failed' ? 'degrade' : undefined,
    }),
    unresolved:
      failureClass === 'worker_failed'
        ? [res.errorMessage ?? res.summary].filter(Boolean).slice(0, 4)
        : failureClass === 'env_unavailable'
          ? [res.errorMessage ?? res.summary].filter(Boolean).slice(0, 2)
          : [],
    taskState,
    presentationContext: {
      title: runtimeSafeTitle(run),
      deliverableTitles: failedArtifacts.map((a) => a.title),
      hasDeliverables: earlyPendingDeliverableIncluded,
      isInteractiveApp: interactiveFailed,
      userSafeNotes: [],
    },
  });
  writeRunContextJsonValue(db, run.id, 'handoff_internal_report', {
    summary: res.summary.slice(0, 4000),
    error_code: res.errorCode ?? null,
    error_message: res.errorMessage?.slice(0, 1000) ?? null,
    acceptance_state: acceptanceStatus,
  });
  const failedPresented = await presentStructuredOutcome({
    db,
    run,
    agentRole,
    handoffId,
    handoff: failedHandoff,
    routeDecision,
    verification: null,
    action,
    safeSummaryKey,
    includeDeliverables: earlyPendingDeliverableIncluded,
    fallbackTitle: runtimeSafeTitle(run),
    hasDeliverables: earlyPendingDeliverableIncluded,
    isInteractiveApp: interactiveFailed,
    isRoutine: input.isRoutine,
    isReminder: false,
    ...(input.onPresentation ? { onPresentation: input.onPresentation } : {}),
    canPresentViaMain,
    canPostWithoutMain,
    taskState,
    rootRunId,
    messageRunId: rootWorker ? run.id : null,
    runEnvelopeStatus: handoffStatusOverride === 'blocked_needs_user' ? 'completed' : 'failed',
    acceptanceEnvelope: 'failed',
    nowIso: new Date().toISOString(),
  });
  return {
    res: { ...res, summary: failedPresented.presentationText },
    runStatus: handoffStatusOverride === 'blocked_needs_user' ? 'completed' : 'failed',
    acceptanceStatus,
    handoff: failedHandoff,
    routeDecision,
    verification: null,
    action: failedPresented.action,
    safeSummaryKey: failedPresented.safeSummaryKey,
    presentationText: failedPresented.presentationText,
    deliverToChat: rootWorker && failedPresented.deliverToChat,
    includeDeliverables: failedPresented.includeDeliverables,
    repaired,
    roundsDelta,
    ...(failedPresented.errorState ? { errorState: failedPresented.errorState } : {}),
  };
}

function runTreeHasBoardDeliverables(db: DatabaseSync, runId: string): boolean {
  const row = db
    .prepare(
      `WITH RECURSIVE run_tree(id) AS (
         SELECT ?
         UNION ALL
         SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
       )
       SELECT 1 AS present FROM boards b
       WHERE b.deleted_at IS NULL
         AND b.source_run_id IN (SELECT id FROM run_tree)
       LIMIT 1`,
    )
    .get(runId) as { present: number } | undefined;
  return Boolean(row);
}

function safeUserNotes(params: {
  readonly evidence: readonly AcceptanceEvidence[];
  readonly isReminder?: boolean | undefined;
}): string[] {
  const notes: string[] = [];
  if (hasStaticFallbackEvidence(params.evidence)) {
    notes.push('这一版按离线方式核对过，没有做实时预览。');
  }
  if (
    params.evidence.some((entry) => entry.kind === 'verifier' && entry.status === 'unavailable')
  ) {
    notes.push('这一版没有完成自动核验。');
  }
  return notes;
}

export function extractContextLibraryItemIds(inputRefs: unknown): string[] {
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

/**
 * Verifier runs integrate into the unified VerificationDecision ledger without orphan runs.
 * Verdicts come only from the Clean-Room Evaluator persisted verdict or strict summary JSON.
 */
export function recordToolDispatchedVerifierDecision(params: {
  readonly db: DatabaseSync;
  readonly verifierRun: RunRow;
  readonly status: 'completed' | 'failed' | 'cancelled';
  readonly summary: string;
  readonly errorCode?: string | undefined;
}): VerificationDecision {
  const parent = params.verifierRun.parent_run_id
    ? (params.db
        .prepare('SELECT id, agent_role FROM runs WHERE id = ?')
        .get(params.verifierRun.parent_run_id) as
        { id: string; agent_role: string | null } | undefined)
    : undefined;
  const subjectRunId =
    parent && normalizeRunAgentRole(parent.agent_role) !== 'verifier'
      ? parent.id
      : params.verifierRun.id;
  const completed = params.status === 'completed';
  const persisted = loadPersistedEvaluatorVerdict(params.db, params.verifierRun.id);
  const parsed = completed
    ? (persisted ??
      parseEvaluatorVerdictSummary(params.summary ?? '') ?? {
        verdict: 'unavailable' as VerificationVerdict,
        reasons: ['evaluator_no_valid_verdict'],
        evidence_refs: [],
        required_changes: [],
        criteria: [],
        verifier_profile: 'evaluator:clean-room' as const,
      })
    : {
        verdict: 'unavailable' as VerificationVerdict,
        reasons: [`evaluator_unavailable:${params.errorCode ?? params.status}`],
        evidence_refs: [],
        required_changes: [],
        criteria: [],
        verifier_profile: 'evaluator:clean-room' as const,
      };
  const verdict: VerificationVerdict = parsed.verdict;
  const reasons =
    parsed.reasons.length > 0
      ? parsed.reasons.slice(0, 16)
      : [
          completed
            ? 'evaluator_no_valid_verdict'
            : `evaluator_unavailable:${params.errorCode ?? params.status}`,
        ];
  const nowIso = new Date().toISOString();
  const existing = params.db
    .prepare(
      'SELECT verification_id, reasons_json, required_changes_json FROM verification_decisions WHERE verifier_run_id = ?',
    )
    .get(params.verifierRun.id) as
    { verification_id: string; reasons_json: string; required_changes_json: string } | undefined;
  if (existing) {
    let existingReasons: string[] = [];
    let existingChanges: string[] = [];
    try {
      const r = JSON.parse(existing.reasons_json) as unknown;
      if (Array.isArray(r)) existingReasons = r.map(String);
      const c = JSON.parse(existing.required_changes_json) as unknown;
      if (Array.isArray(c)) existingChanges = c.map(String);
    } catch {
      // malformed legacy row; fall back to fresh parsed values
    }
    return {
      verification_id: existing.verification_id,
      run_id: subjectRunId,
      handoff_id: resolveHandoffId(params.db, subjectRunId),
      verdict,
      reasons: existingReasons.length > 0 ? existingReasons : reasons,
      evidence_refs: [...parsed.evidence_refs],
      required_changes:
        existingChanges.length > 0 ? existingChanges : parsed.required_changes.slice(0, 16),
      checked_at: nowIso,
      verifier_profile: 'evaluator:clean-room',
    };
  }
  const decision: VerificationDecision = {
    verification_id: nextVerificationId(),
    run_id: subjectRunId,
    handoff_id: resolveHandoffId(params.db, subjectRunId),
    verdict,
    reasons,
    evidence_refs: [...parsed.evidence_refs],
    required_changes: parsed.required_changes.slice(0, 16),
    checked_at: nowIso,
    verifier_profile: 'evaluator:clean-room',
  };
  persistVerificationDecision(params.db, decision, params.verifierRun.id);
  return decision;
}

export function listVerificationDecisionsForRunTree(
  db: DatabaseSync,
  runId: string,
): Array<Record<string, unknown>> {
  return db
    .prepare(
      `WITH RECURSIVE run_tree(id) AS (
         SELECT ?
         UNION ALL
         SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
       )
       SELECT * FROM verification_decisions
       WHERE run_id IN (SELECT id FROM run_tree)
       ORDER BY created_at DESC`,
    )
    .all(runId) as Array<Record<string, unknown>>;
}

export interface RouteMetricBreakdown {
  readonly runs: number;
  readonly avg_latency_ms: number | null;
  readonly cost_usd: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_tokens: number;
  readonly main_input_tokens: number;
  readonly main_output_tokens: number;
  readonly verifier_input_tokens: number;
  readonly verifier_output_tokens: number;
}

export function summarizeRouteMetrics(db: DatabaseSync): {
  readonly mapping_version: string;
  readonly total_runs: number;
  readonly by_route: Record<string, number>;
  readonly by_rule: Record<string, number>;
  readonly by_reason: Record<string, number>;
  readonly fc_share: number;
  readonly window_days: number;
  readonly observed_from: string | null;
  readonly observed_until: string | null;
  readonly by_mapping_version: Record<string, number>;
  readonly by_rule_by_version: Record<string, Record<string, number>>;
  readonly segments: {
    readonly simple: RouteMetricBreakdown;
    readonly complex: RouteMetricBreakdown;
  };
  readonly by_route_metrics: Record<string, RouteMetricBreakdown>;
} {
  type MetricRunRow = {
    id: string;
    verification_route: string;
    route_rule_id: string | null;
    route_reason_codes_json: string;
    route_mapping_version: string | null;
    created_at: string;
    updated_at: string;
  };
  const windowDays = 7;
  const windowStartIso = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString();
  const rows = db
    .prepare(
      `SELECT id, verification_route, route_rule_id, route_reason_codes_json,
              route_mapping_version, created_at, updated_at
       FROM runs
       WHERE agent_role <> 'verifier'
         AND created_at >= ?
       ORDER BY created_at ASC`,
    )
    .all(windowStartIso) as MetricRunRow[];
  type UsageTotals = {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    costUsd: number;
  };
  const zeroUsage = (): UsageTotals => ({
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    costUsd: 0,
  });
  const addUsage = (target: UsageTotals, source: UsageTotals): void => {
    target.inputTokens += source.inputTokens;
    target.outputTokens += source.outputTokens;
    target.cacheReadTokens += source.cacheReadTokens;
    target.costUsd += source.costUsd;
  };
  const usageByRun = new Map<string, UsageTotals>();
  const mainByRun = new Map<string, UsageTotals>();
  const usageRows = db
    .prepare(
      `SELECT run_id, plane, layer,
              COALESCE(SUM(input_tokens), 0) AS input_tokens,
              COALESCE(SUM(output_tokens), 0) AS output_tokens,
              COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(cost_usd), 0) AS cost_usd
       FROM model_usage
       WHERE run_id IS NOT NULL
       GROUP BY run_id, plane, layer`,
    )
    .all() as Array<{
    run_id: string;
    plane: string;
    layer: string | null;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cost_usd: number;
  }>;
  for (const row of usageRows) {
    const usage: UsageTotals = {
      inputTokens: Number(row.input_tokens) || 0,
      outputTokens: Number(row.output_tokens) || 0,
      cacheReadTokens: Number(row.cache_read_tokens) || 0,
      costUsd: Number(row.cost_usd) || 0,
    };
    const total = usageByRun.get(row.run_id) ?? zeroUsage();
    addUsage(total, usage);
    usageByRun.set(row.run_id, total);
    if (row.plane === 'interaction' && (row.layer === 'main' || row.layer === 'chat')) {
      const main = mainByRun.get(row.run_id) ?? zeroUsage();
      addUsage(main, usage);
      mainByRun.set(row.run_id, main);
    }
  }
  const verifierBySubjectRun = new Map<string, UsageTotals>();
  const verifierRows = db
    .prepare(
      `SELECT vd.run_id AS subject_run_id,
              COALESCE(SUM(mu.input_tokens), 0) AS input_tokens,
              COALESCE(SUM(mu.output_tokens), 0) AS output_tokens,
              COALESCE(SUM(mu.cache_read_tokens), 0) AS cache_read_tokens,
              COALESCE(SUM(mu.cost_usd), 0) AS cost_usd
       FROM verification_decisions vd
       JOIN model_usage mu ON mu.run_id = vd.verifier_run_id
       GROUP BY vd.run_id`,
    )
    .all() as Array<{
    subject_run_id: string;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cost_usd: number;
  }>;
  for (const row of verifierRows) {
    verifierBySubjectRun.set(row.subject_run_id, {
      inputTokens: Number(row.input_tokens) || 0,
      outputTokens: Number(row.output_tokens) || 0,
      cacheReadTokens: Number(row.cache_read_tokens) || 0,
      costUsd: Number(row.cost_usd) || 0,
    });
  }
  type Accumulator = {
    runs: number;
    latencySumMs: number;
    latencyCount: number;
    costUsd: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    mainInputTokens: number;
    mainOutputTokens: number;
    verifierInputTokens: number;
    verifierOutputTokens: number;
  };
  const newAccumulator = (): Accumulator => ({
    runs: 0,
    latencySumMs: 0,
    latencyCount: 0,
    costUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    mainInputTokens: 0,
    mainOutputTokens: 0,
    verifierInputTokens: 0,
    verifierOutputTokens: 0,
  });
  const finalizeAccumulator = (acc: Accumulator): RouteMetricBreakdown => ({
    runs: acc.runs,
    avg_latency_ms: acc.latencyCount > 0 ? Math.round(acc.latencySumMs / acc.latencyCount) : null,
    cost_usd: Math.round(acc.costUsd * 1_000_000) / 1_000_000,
    input_tokens: acc.inputTokens,
    output_tokens: acc.outputTokens,
    cache_read_tokens: acc.cacheReadTokens,
    main_input_tokens: acc.mainInputTokens,
    main_output_tokens: acc.mainOutputTokens,
    verifier_input_tokens: acc.verifierInputTokens,
    verifier_output_tokens: acc.verifierOutputTokens,
  });
  const addRunToAccumulator = (acc: Accumulator, row: MetricRunRow): void => {
    acc.runs += 1;
    const started = Date.parse(row.created_at);
    const finished = Date.parse(row.updated_at);
    if (Number.isFinite(started) && Number.isFinite(finished) && finished >= started) {
      acc.latencySumMs += finished - started;
      acc.latencyCount += 1;
    }
    const direct = usageByRun.get(row.id) ?? zeroUsage();
    const main = mainByRun.get(row.id) ?? zeroUsage();
    const verifier = verifierBySubjectRun.get(row.id) ?? zeroUsage();
    acc.costUsd += direct.costUsd + verifier.costUsd;
    acc.inputTokens += direct.inputTokens + verifier.inputTokens;
    acc.outputTokens += direct.outputTokens + verifier.outputTokens;
    acc.cacheReadTokens += direct.cacheReadTokens + verifier.cacheReadTokens;
    acc.mainInputTokens += main.inputTokens;
    acc.mainOutputTokens += main.outputTokens;
    acc.verifierInputTokens += verifier.inputTokens;
    acc.verifierOutputTokens += verifier.outputTokens;
  };
  const byRoute: Record<string, number> = {};
  const byRule: Record<string, number> = {};
  const byReason: Record<string, number> = {};
  const byMappingVersion: Record<string, number> = {};
  const byRuleByVersion: Record<string, Record<string, number>> = {};
  const routeAccumulators = new Map<string, Accumulator>();
  const simpleAcc = newAccumulator();
  const complexAcc = newAccumulator();
  let fc = 0;
  let observedFrom: string | null = null;
  let observedUntil: string | null = null;
  for (const row of rows) {
    if (observedFrom === null || row.created_at < observedFrom) observedFrom = row.created_at;
    if (observedUntil === null || row.updated_at > observedUntil) observedUntil = row.updated_at;
    byRoute[row.verification_route] = (byRoute[row.verification_route] ?? 0) + 1;
    const rule = row.route_rule_id ?? 'unknown';
    byRule[rule] = (byRule[rule] ?? 0) + 1;
    if (rule === 'R-EVAL-FC-01' || rule === 'R-COMPLEX-FC-01') fc += 1;
    const version = row.route_mapping_version ?? 'unknown';
    byMappingVersion[version] = (byMappingVersion[version] ?? 0) + 1;
    const ruleVersion = byRuleByVersion[version] ?? {};
    ruleVersion[rule] = (ruleVersion[rule] ?? 0) + 1;
    byRuleByVersion[version] = ruleVersion;
    let routeAcc = routeAccumulators.get(row.verification_route);
    if (!routeAcc) {
      routeAcc = newAccumulator();
      routeAccumulators.set(row.verification_route, routeAcc);
    }
    addRunToAccumulator(routeAcc, row);
    const isSimple =
      row.verification_route === 'none' ||
      row.verification_route === 'surface_only' ||
      row.verification_route === 'check_only';
    addRunToAccumulator(isSimple ? simpleAcc : complexAcc, row);
    try {
      const reasons = JSON.parse(row.route_reason_codes_json) as unknown;
      if (Array.isArray(reasons)) {
        for (const reason of reasons) {
          const key = String(reason);
          byReason[key] = (byReason[key] ?? 0) + 1;
        }
      }
    } catch {
      // ignore malformed legacy rows
    }
  }
  const byRouteMetrics: Record<string, RouteMetricBreakdown> = {};
  for (const [route, acc] of routeAccumulators) {
    byRouteMetrics[route] = finalizeAccumulator(acc);
  }
  return {
    mapping_version: ROUTE_MAPPING_VERSION,
    total_runs: rows.length,
    by_route: byRoute,
    by_rule: byRule,
    by_reason: byReason,
    fc_share: rows.length > 0 ? fc / rows.length : 0,
    window_days: windowDays,
    observed_from: observedFrom,
    observed_until: observedUntil,
    by_mapping_version: byMappingVersion,
    by_rule_by_version: byRuleByVersion,
    segments: {
      simple: finalizeAccumulator(simpleAcc),
      complex: finalizeAccumulator(complexAcc),
    },
    by_route_metrics: byRouteMetrics,
  };
}

export type { WorkerRunResult };
