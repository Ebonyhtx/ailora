import type { DatabaseSync } from 'node:sqlite';
import type {
  AcceptanceAction,
  AcceptanceSafeSummaryKey,
  ProgressState,
  RouteDecision,
  SubagentHandoff,
  TurnErrorState,
  VerificationDecision,
  WorkerAdapterKind,
} from '@ailora/protocol';
import { withImmediateTx } from '../../db/index.js';
import type { WatchObserver } from '../../watch/index.js';
import type { RunRow, RunStore } from '../checkpointer.js';
import {
  clearRunContextValue,
  collectArtifacts,
  getRootRunId,
  isInteractiveAppRun,
  isRootWorker,
  parseBrief,
  parseRunContextJson,
  safeText,
  type PipelineAgentRole,
} from './artifacts.js';
import {
  buildStructuredHandoff,
  nextAcceptanceDecisionId,
  persistStructuredHandoffRow,
  resolveHandoffId,
} from './handoff.js';
import {
  failureObject,
  getOrCreateTaskState,
  type TaskAcceptanceStateRow,
} from './retry-policy.js';
import { loadRouteDecision } from './route.js';

export type { PipelineAgentRole };

export interface AcceptancePresentationRequest {
  readonly run: RunRow;
  readonly routeDecision: RouteDecision;
  readonly handoff: SubagentHandoff;
  readonly verification: VerificationDecision | null;
  readonly runtimeAction: AcceptanceAction;
  readonly runtimeSafeSummaryKey: AcceptanceSafeSummaryKey;
  readonly includeDeliverables: boolean;
  readonly isRoutine: boolean;
  readonly isReminder: boolean;
  readonly reminderDetail?: string | undefined;
  readonly agentRole: PipelineAgentRole;
}

export interface AcceptancePresentationResponse {
  readonly deliverToChat: boolean;
  readonly action: AcceptanceAction;
  readonly safeSummaryKey: AcceptanceSafeSummaryKey;
  readonly presentationText: string;
  readonly includeDeliverables: boolean;
  readonly errorState?: TurnErrorState | undefined;
}

export type AcceptancePresentationCallback = (
  request: AcceptancePresentationRequest,
) => AcceptancePresentationResponse | Promise<AcceptancePresentationResponse>;

export const NO_REPLY_SILENT_SUMMARY = '本次巡检未见新变化，已静默记入足迹。';

export interface RunAcceptancePipelineInput {
  readonly db: DatabaseSync;
  readonly dataDir: string;
  readonly store: RunStore;
  readonly gateway: import('../../llm/index.js').ModelGateway;
  readonly run: RunRow;
  readonly agentRole: PipelineAgentRole;
  readonly adapter: import('../../worker/index.js').WorkerAdapter;
  readonly adapterKind: WorkerAdapterKind;
  readonly executeAttempt: (options?: {
    readonly idempotencyKey?: string | undefined;
  }) => Promise<import('../../worker/index.js').WorkerRunResult>;
  readonly persistSummary: (text: string) => void;
  readonly res: import('../../worker/index.js').WorkerRunResult;
  readonly criteria: readonly string[];
  readonly taskMeta: Record<string, unknown>;
  readonly workspaceSubdir: string;
  readonly abortSignal: AbortSignal;
  /** Runtime-driven five-state progress hook (ADR-0041 §10); fixed state keys only. */
  readonly onProgress?:
    | ((event: {
        readonly state: ProgressState;
        readonly reason: string;
        readonly terminal?: boolean | undefined;
      }) => void)
    | undefined;
  readonly watchObserver: Pick<WatchObserver, 'inspectCarrierFloor'>;
  readonly browserPort?: import('@ailora/protocol').BrowserSessionPort | undefined;
  readonly workerRegistry?: import('../../worker/index.js').WorkerRegistry | undefined;
  readonly approvalGate?: import('../../approval/index.js').ApprovalGate | undefined;
  readonly sandboxClient?:
    import('../../capabilities/index.js').SandboxClientLike | null | undefined;
  readonly sandboxImage?: string | undefined;
  readonly onPresentation?: AcceptancePresentationCallback | undefined;
  readonly isRoutine: boolean;
  readonly isReminder?: boolean | undefined;
  readonly reminderDetail?: string | undefined;
}

export interface RunAcceptancePipelineResult {
  readonly res: import('../../worker/index.js').WorkerRunResult;
  readonly runStatus: 'completed' | 'failed';
  readonly acceptanceStatus:
    | 'unknown'
    | 'passed'
    | 'failed'
    | 'not_applicable'
    | 'verified_pass'
    | 'surface_only_unverified'
    | 'env_unavailable';
  readonly handoff: SubagentHandoff;
  readonly routeDecision: RouteDecision;
  readonly verification: VerificationDecision | null;
  readonly action: AcceptanceAction;
  readonly safeSummaryKey: AcceptanceSafeSummaryKey;
  readonly presentationText: string;
  readonly deliverToChat: boolean;
  readonly includeDeliverables: boolean;
  readonly errorState?: TurnErrorState | undefined;
  readonly repaired: boolean;
  readonly roundsDelta: number;
  readonly interruption?: import('../../worker/index.js').WorkerRunResult | undefined;
}

export function persistAcceptanceDecision(
  db: DatabaseSync,
  input: {
    readonly runId: string;
    readonly handoffId: string;
    readonly verificationId?: string | undefined;
    readonly action: AcceptanceAction;
    readonly safeSummaryKey: AcceptanceSafeSummaryKey;
    readonly attempt: number;
    readonly costUsd: number;
    readonly presentationText: string;
  },
): { readonly decision_id: string } {
  const id = nextAcceptanceDecisionId();
  const nowIso = new Date().toISOString();
  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO acceptance_decisions (
         id, run_id, handoff_id, verification_id, action, safe_summary_key,
         attempt, cost_usd, presentation_text, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.runId,
      input.handoffId,
      input.verificationId ?? null,
      input.action,
      input.safeSummaryKey,
      input.attempt,
      input.costUsd,
      input.presentationText,
      nowIso,
    );
  });
  return { decision_id: id };
}

export interface PresentOutcomeInput {
  readonly db: DatabaseSync;
  readonly run: RunRow;
  readonly agentRole: PipelineAgentRole;
  readonly handoffId: string;
  readonly handoff: SubagentHandoff;
  readonly routeDecision: RouteDecision;
  readonly verification: VerificationDecision | null;
  readonly action: AcceptanceAction;
  readonly safeSummaryKey: AcceptanceSafeSummaryKey;
  readonly includeDeliverables: boolean;
  readonly fallbackTitle: string;
  readonly hasDeliverables: boolean;
  readonly isInteractiveApp: boolean;
  readonly isRoutine: boolean;
  readonly isReminder: boolean;
  readonly reminderDetail?: string | undefined;
  readonly onPresentation?: AcceptancePresentationCallback | undefined;
  readonly canPresentViaMain: boolean;
  readonly canPostWithoutMain: boolean;
  /** `[NO_REPLY]` scheduled-monitor silence: keep audit handoff, skip main turn/cards/chat. */
  readonly silentNoReply?: boolean | undefined;
  readonly taskState: TaskAcceptanceStateRow;
  readonly rootRunId: string;
  readonly messageRunId: string | null;
  readonly runEnvelopeStatus: string;
  readonly acceptanceEnvelope: 'passed' | 'failed' | 'unknown';
  readonly nowIso: string;
}

export interface PresentedOutcome {
  readonly presentationText: string;
  readonly deliverToChat: boolean;
  readonly action: AcceptanceAction;
  readonly safeSummaryKey: AcceptanceSafeSummaryKey;
  readonly includeDeliverables: boolean;
  readonly errorState?: TurnErrorState | undefined;
}

export async function presentStructuredOutcome(
  input: PresentOutcomeInput,
): Promise<PresentedOutcome> {
  const silentNoReply = input.silentNoReply === true;
  const internalSummary = silentNoReply
    ? NO_REPLY_SILENT_SUMMARY
    : safeText(input.fallbackTitle, 80, '');
  let deliverToChat =
    !silentNoReply && input.canPresentViaMain && Boolean(input.onPresentation)
      ? input.canPostWithoutMain
      : false;
  let presentationText = silentNoReply ? NO_REPLY_SILENT_SUMMARY : '';
  let errorState: TurnErrorState | undefined;
  let action = input.action;
  let safeSummaryKey = input.safeSummaryKey;
  let includeDeliverables = silentNoReply ? false : input.includeDeliverables;
  let effectiveEnvelopeStatus = input.handoff.status;
  let effectiveAcceptanceEnvelope = input.acceptanceEnvelope;

  // Defense in depth: a completed/passed handoff may never carry a failed verifier row while
  // remaining a successful delivery. Downgrade fail-closed before any presentation.
  if (
    !silentNoReply &&
    input.handoff.status === 'completed' &&
    input.handoff.acceptance_evidence.some(
      (entry) => entry.kind === 'verifier' && entry.status === 'failed',
    )
  ) {
    input.handoff.status = 'failed';
    input.handoff.failure = failureObject({
      failureClass: 'deliverable_defect',
      safeKey: 'delivery_failed',
      hint: 'degrade',
    });
    input.handoff.presentation_context = {
      ...input.handoff.presentation_context,
      has_deliverables: false,
    };
    action = 'degrade';
    safeSummaryKey = 'delivery_failed';
    includeDeliverables = false;
    effectiveEnvelopeStatus = 'failed';
    effectiveAcceptanceEnvelope = 'failed';
  }
  const baselineAction = action;
  const baselineSafeSummaryKey = safeSummaryKey;
  const baselineIncludeDeliverables = includeDeliverables;

  persistStructuredHandoffRow(input.db, input.handoff, {
    runId: input.run.id,
    parentRunId: input.run.parent_run_id,
    threadId: input.run.thread_id,
    goal: safeText(input.handoff.presentation_context.title, 120, '这件事'),
    status: effectiveEnvelopeStatus,
    acceptance: effectiveAcceptanceEnvelope,
    summaryMd: internalSummary,
    ...(silentNoReply ? { suggestedDelivery: 'silent' as const } : {}),
    nowIso: input.nowIso,
  });
  if (silentNoReply) {
    const suppressedAt = new Date().toISOString();
    withImmediateTx(input.db, () => {
      input.db
        .prepare(
          `UPDATE subagent_handoffs
           SET decision = 'skip', delivery_status = 'suppressed', decided_at = ?, updated_at = ?
           WHERE run_id = ?`,
        )
        .run(suppressedAt, suppressedAt, input.run.id);
    });
  }

  if (!silentNoReply && input.canPresentViaMain && input.onPresentation) {
    try {
      const presented = await input.onPresentation({
        run: input.run,
        routeDecision: input.routeDecision,
        handoff: input.handoff,
        verification: input.verification,
        runtimeAction: action,
        runtimeSafeSummaryKey: safeSummaryKey,
        includeDeliverables,
        isRoutine: input.isRoutine,
        isReminder: input.isReminder,
        ...(input.reminderDetail ? { reminderDetail: input.reminderDetail } : {}),
        agentRole: input.agentRole,
      });
      if (presented.errorState) {
        // ADR-0089: presentation failure never retroactively downgrades a verified/completed
        // run or strips deterministic deliverables, while preserving any prior defense-in-depth
        // downgrade (`baselineAction`/`baselineSafeSummaryKey`).
        errorState = presented.errorState;
        action = baselineAction;
        safeSummaryKey = baselineSafeSummaryKey;
        presentationText = '';
        includeDeliverables =
          baselineAction === 'deliver' &&
          baselineIncludeDeliverables &&
          input.handoff.presentation_context.has_deliverables;
        deliverToChat = false;
      } else if (presented.deliverToChat && !presented.presentationText.trim()) {
        errorState = { code: 'presentation_unavailable', retryable: true };
        action = baselineAction;
        safeSummaryKey = baselineSafeSummaryKey;
        presentationText = '';
        includeDeliverables =
          baselineAction === 'deliver' &&
          baselineIncludeDeliverables &&
          input.handoff.presentation_context.has_deliverables;
        deliverToChat = false;
      } else {
        action = presented.action;
        safeSummaryKey = presented.safeSummaryKey;
        includeDeliverables = presented.includeDeliverables;
        presentationText = presented.presentationText;
        deliverToChat = presented.deliverToChat && presentationText.trim().length > 0;
      }
      persistStructuredHandoffRow(input.db, input.handoff, {
        runId: input.run.id,
        parentRunId: input.run.parent_run_id,
        threadId: input.run.thread_id,
        goal: safeText(input.handoff.presentation_context.title, 120, '这件事'),
        status: effectiveEnvelopeStatus,
        acceptance: effectiveAcceptanceEnvelope,
        summaryMd: errorState ? '' : presentationText,
        nowIso: new Date().toISOString(),
      });
    } catch {
      errorState = { code: 'presentation_unavailable', retryable: true };
      action = baselineAction;
      safeSummaryKey = baselineSafeSummaryKey;
      presentationText = '';
      includeDeliverables =
        baselineAction === 'deliver' &&
        baselineIncludeDeliverables &&
        input.handoff.presentation_context.has_deliverables;
      deliverToChat = false;
      persistStructuredHandoffRow(input.db, input.handoff, {
        runId: input.run.id,
        parentRunId: input.run.parent_run_id,
        threadId: input.run.thread_id,
        goal: safeText(input.handoff.presentation_context.title, 120, '这件事'),
        status: effectiveEnvelopeStatus,
        acceptance: effectiveAcceptanceEnvelope,
        summaryMd: '',
        nowIso: new Date().toISOString(),
      });
    }
  }
  if (silentNoReply) {
    presentationText = NO_REPLY_SILENT_SUMMARY;
    deliverToChat = false;
    includeDeliverables = false;
  } else if (action !== baselineAction) {
    if (action === 'degrade') {
      const deliveredPartial = includeDeliverables && input.handoff.artifacts.length > 0;
      input.handoff.status = deliveredPartial ? 'partial' : 'failed';
      input.handoff.failure = failureObject({
        failureClass: 'deliverable_defect',
        safeKey: safeSummaryKey,
        hint: 'degrade',
      });
      input.handoff.presentation_context = {
        ...input.handoff.presentation_context,
        has_deliverables: deliveredPartial,
      };
      effectiveEnvelopeStatus = input.handoff.status;
      effectiveAcceptanceEnvelope = 'failed';
    } else if (action === 'ask_user') {
      input.handoff.status = 'blocked_needs_user';
      input.handoff.failure = failureObject({
        failureClass: 'needs_user_decision',
        safeKey: 'needs_user_decision',
        hint: 'ask_user',
      });
      input.handoff.presentation_context = {
        ...input.handoff.presentation_context,
        has_deliverables: false,
      };
      effectiveEnvelopeStatus = 'blocked_needs_user';
      effectiveAcceptanceEnvelope = 'failed';
      includeDeliverables = false;
    }
    persistStructuredHandoffRow(input.db, input.handoff, {
      runId: input.run.id,
      parentRunId: input.run.parent_run_id,
      threadId: input.run.thread_id,
      goal: safeText(input.handoff.presentation_context.title, 120, '这件事'),
      status: effectiveEnvelopeStatus,
      acceptance: effectiveAcceptanceEnvelope,
      summaryMd: presentationText,
      nowIso: new Date().toISOString(),
    });
  }

  persistAcceptanceDecision(input.db, {
    runId: input.run.id,
    handoffId: input.handoffId,
    ...(input.verification ? { verificationId: input.verification.verification_id } : {}),
    action,
    safeSummaryKey,
    attempt: input.taskState.defect_repair_attempts,
    costUsd: input.taskState.repair_cost_usd,
    presentationText,
  });

  return {
    presentationText,
    deliverToChat:
      deliverToChat &&
      Boolean(input.onPresentation) &&
      (input.canPostWithoutMain || input.canPresentViaMain),
    action,
    safeSummaryKey,
    includeDeliverables,
    ...(errorState ? { errorState } : {}),
  };
}

export async function presentSopOutcome(input: {
  readonly db: DatabaseSync;
  readonly dataDir?: string | undefined;
  readonly run: RunRow;
  readonly isReminder: boolean;
  readonly reminderDetail?: string | undefined;
  readonly isRoutine: boolean;
  readonly onPresentation?: AcceptancePresentationCallback | undefined;
}): Promise<{
  readonly handoff: SubagentHandoff;
  readonly presentationText: string;
  readonly deliverToChat: boolean;
  readonly includeDeliverables: boolean;
  readonly action: AcceptanceAction;
  readonly safeSummaryKey: AcceptanceSafeSummaryKey;
  readonly errorState?: TurnErrorState | undefined;
}> {
  const { db, run } = input;
  const handoffId = resolveHandoffId(db, run.id);
  const rootRunId = getRootRunId(db, run.id);
  const taskState = getOrCreateTaskState(db, rootRunId);
  const routeDecision = loadRouteDecision(run, []);
  const brief = parseBrief(run);
  const artifacts = input.isReminder
    ? []
    : collectArtifacts({
        db,
        dataDir: input.dataDir ?? '',
        runId: run.id,
        workspaceSubdir: `tasks/${run.id}`,
        resArtifacts: [],
        includeTree: false,
      });
  const interactive = !input.isReminder && isInteractiveAppRun(db, run.id, artifacts);
  const includeDeliverables = !input.isReminder && artifacts.length > 0;
  const safeSummaryKey: AcceptanceSafeSummaryKey = input.isReminder
    ? 'reminder_delivered'
    : interactive
      ? 'delivered_interactive_app'
      : 'delivered';
  const meta = parseRunContextJson<Record<string, unknown>>(db, run.id, 'task_meta');
  const intent =
    typeof meta?.['intent'] === 'string' && meta['intent'].trim()
      ? String(meta['intent']).trim()
      : run.title;
  const handoff = buildStructuredHandoff({
    db,
    run,
    handoffId,
    agentRole: 'worker',
    status: 'completed',
    routeDecision,
    brief,
    criteria: [],
    workspaceSubdir: `tasks/${run.id}`,
    artifacts,
    acceptanceEvidence: [],
    taskState,
    ...(brief.delivery_mode ? { deliveryMode: brief.delivery_mode } : {}),
    presentationContext: {
      title: input.isReminder ? run.title : safeText(run.title, 120, '这件事'),
      deliverableTitles: artifacts.map((artifact) => artifact.title),
      hasDeliverables: includeDeliverables,
      isInteractiveApp: interactive,
      userSafeNotes: [],
    },
  });
  const rootWorker = isRootWorker(run);
  const presented = await presentStructuredOutcome({
    db,
    run,
    agentRole: 'worker',
    handoffId,
    handoff,
    routeDecision,
    verification: null,
    action: 'deliver',
    safeSummaryKey,
    includeDeliverables,
    fallbackTitle: input.isReminder ? run.title : safeText(run.title, 120, '这件事'),
    hasDeliverables: includeDeliverables,
    isInteractiveApp: interactive,
    isRoutine: input.isRoutine,
    isReminder: input.isReminder,
    ...(input.isReminder ? { reminderDetail: input.reminderDetail ?? intent } : {}),
    ...(input.onPresentation ? { onPresentation: input.onPresentation } : {}),
    canPresentViaMain: rootWorker,
    canPostWithoutMain: rootWorker,
    taskState,
    rootRunId,
    messageRunId: run.id,
    runEnvelopeStatus: 'completed',
    acceptanceEnvelope: 'passed',
    nowIso: new Date().toISOString(),
  });
  return {
    handoff,
    presentationText: presented.presentationText,
    deliverToChat: rootWorker && presented.deliverToChat,
    includeDeliverables: presented.includeDeliverables,
    action: presented.action,
    safeSummaryKey: presented.safeSummaryKey,
    ...(presented.errorState ? { errorState: presented.errorState } : {}),
  };
}

export { clearRunContextValue };
