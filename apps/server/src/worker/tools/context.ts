import {
  AiloraError,
  HumanCheckpointRequestSchema,
  type CheckpointSpend,
  type ModelModalCapabilities,
} from '@ailora/protocol';
import { ActionAuthorizer, type PermissionDetail } from '../../approval/index.js';
import type { AudioTranscriberLike } from '../../capabilities/index.js';
import type { TemporaryVisualObservationInput } from '../../config/context-masking.js';
import { appendAuditLog } from '../../db/index.js';
import type { ApiProtocol } from '../../llm/index.js';
import type { WorkerApprovalRequest, WorkerExecutionContext, WorkerTaskSpec } from '../adapter.js';
import type {
  FfmpegKeyframesRunnerPort,
  FfprobeRunnerPort,
  LibraryItemReaderPort,
  LocalAsrRunnerPort,
  PdfTextExtractorPort,
  VisionFallbackModelPort,
} from '../multimodal-read.js';
import {
  computeToolIdempotencyKey,
  lookupToolIdempotency,
  rememberToolIdempotency,
  saveReadHashes,
  sha256Hex,
} from '../run-state.js';
import { assertWorkerSkillAuthorized } from '../skill-catalog.js';
import { createWorkspaceSnapshot, findPreMutationSnapshot } from '../workspace-snapshots.js';
import {
  buildWorkerPolicyDenialResult,
  type PendingBrowserTakeoverState,
  type PendingCheckpointState,
  type PendingPaymentReconfirmState,
  type WorkerToolsSessionState,
} from './skill-scope.js';

export interface WorkerToolsContext {
  readonly spec: WorkerTaskSpec;
  readonly ctx: WorkerExecutionContext;
  readonly workspaceDir: string;
  readonly state: WorkerToolsSessionState;
  readonly audioTranscriber?: AudioTranscriberLike | undefined;
  readonly apiProtocol?: ApiProtocol | undefined;
  readonly modelCapabilities?: ModelModalCapabilities | undefined;
  readonly spillDir?: string | undefined;
  readonly mediaScratchDir?: string | undefined;
  readonly libraryReader?: LibraryItemReaderPort | undefined;
  readonly pdfTextExtractor?: PdfTextExtractorPort | undefined;
  readonly localAsrRunner?: LocalAsrRunnerPort | undefined;
  readonly ffprobeRunner?: FfprobeRunnerPort | undefined;
  readonly ffmpegKeyframesRunner?: FfmpegKeyframesRunnerPort | undefined;
  readonly visionFallbackModel?: VisionFallbackModelPort | undefined;
  readonly onPendingVisualObservation?:
    ((obs: TemporaryVisualObservationInput) => void) | undefined;
  readonly authorizer: ActionAuthorizer;
  readonly repairIdempotencyKey: string;
  readonly ensurePreMutationSnapshot: () => void;
  readonly checkActiveSkill: (toolName: string, egressHost?: string) => string | null;
  readonly recordWorkerDenial: (
    toolName: string,
    reasonCode: string,
    policy?: string,
    metadata?: Readonly<Record<string, unknown>>,
  ) => void;
  readonly localPolicyDenial: (
    toolName: string,
    reasonCode: string,
    options?: {
      readonly path?: string | undefined;
      readonly metadata?: Readonly<Record<string, unknown>> | undefined;
      readonly message?: string | undefined;
      readonly agentFeedback?: string | undefined;
      readonly userSummary?: string | undefined;
      readonly extra?: Readonly<Record<string, unknown>> | undefined;
    },
  ) => Record<string, unknown>;
  readonly localPathPolicyDenial: (
    toolName: string,
    err: AiloraError,
    path: string,
  ) => Record<string, unknown>;
  readonly pathPolicyDenialFromError: (
    toolName: string,
    err: AiloraError,
    path: string,
  ) => Record<string, unknown>;
  readonly policyDenialFromError: (
    toolName: string,
    err: AiloraError,
    metadata?: Readonly<Record<string, unknown>>,
  ) => Record<string, unknown>;
  readonly policyDenialFromCaught: (
    toolName: string,
    err: unknown,
    metadata?: Readonly<Record<string, unknown>>,
  ) => Record<string, unknown> | null;
  readonly suspendForApproval: (request: WorkerApprovalRequest) => Record<string, unknown>;
  readonly suspendForCheckpoint: (pending: PendingCheckpointState) => Record<string, unknown>;
  readonly suspendForPaymentReconfirm: (
    pending: PendingPaymentReconfirmState,
  ) => Record<string, unknown>;
  readonly suspendForBrowserTakeover: (
    pending: PendingBrowserTakeoverState,
  ) => Record<string, unknown>;
  readonly handleSpendOrCheckpointError: (err: unknown) => Record<string, unknown> | null;
  readonly authorizeOrSetApproval: (request: {
    readonly connector: string;
    readonly destination: string;
    readonly use_case: string;
    readonly impact_summary: string;
    readonly risk_tier: 'low' | 'medium' | 'high';
    readonly detail?: PermissionDetail | undefined;
  }) => Record<string, unknown> | null;
  readonly persistReadHashes: () => void;
  readonly toolIdemKey: (
    toolName: string,
    explicitKey: string | undefined,
    material: unknown,
  ) => string;
  readonly wrapUntrustedArtifactText: (text: string, source: string) => string;
  readonly cachedIdempotentResult: (
    key: string,
    stillValid?: (cached: Record<string, unknown>) => boolean,
  ) => Record<string, unknown> | null;
  readonly rememberIdempotentResult: (
    key: string,
    toolName: string,
    result: Record<string, unknown>,
  ) => void;
  readonly startStep: (
    name: string,
    capability: string,
    detailMd?: string,
    meta?: Record<string, unknown>,
  ) => string | undefined;
  readonly endStep: (
    stepId: string | undefined,
    name: string,
    capability: string,
    ok: boolean,
    detailMd?: string,
    meta?: Record<string, unknown>,
    keyInput?: unknown,
  ) => void;
}

export function createWorkerToolsContext(input: {
  readonly spec: WorkerTaskSpec;
  readonly ctx: WorkerExecutionContext;
  readonly workspaceDir: string;
  readonly state: WorkerToolsSessionState;
  readonly audioTranscriber?: AudioTranscriberLike | undefined;
  readonly apiProtocol?: ApiProtocol | undefined;
  readonly modelCapabilities?: ModelModalCapabilities | undefined;
  readonly spillDir?: string | undefined;
  readonly mediaScratchDir?: string | undefined;
  readonly libraryReader?: LibraryItemReaderPort | undefined;
  readonly pdfTextExtractor?: PdfTextExtractorPort | undefined;
  readonly localAsrRunner?: LocalAsrRunnerPort | undefined;
  readonly ffprobeRunner?: FfprobeRunnerPort | undefined;
  readonly ffmpegKeyframesRunner?: FfmpegKeyframesRunnerPort | undefined;
  readonly visionFallbackModel?: VisionFallbackModelPort | undefined;
  readonly onPendingVisualObservation?:
    ((obs: TemporaryVisualObservationInput) => void) | undefined;
}): WorkerToolsContext {
  const {
    spec,
    ctx,
    workspaceDir,
    state,
    audioTranscriber,
    apiProtocol,
    modelCapabilities,
    spillDir,
    mediaScratchDir,
    libraryReader,
    pdfTextExtractor,
    localAsrRunner,
    ffprobeRunner,
    ffmpegKeyframesRunner,
    visionFallbackModel,
    onPendingVisualObservation,
  } = input;

  // Main Agent turns execute workspace tools (`write`, `edit`, `shell`, `publish`) directly on the
  // unified `AgentLoop` with a synthetic `main_<threadId>` runId that has no row in `runs`. Skip
  // FK-constrained `run_context` / `workspace_snapshots` persistence for synthetic main runIds and
  // retain read hashes & tool idempotency cleanly in memory for the active turn.
  const hasPersistedRunRow = (() => {
    try {
      return Boolean(ctx.db.prepare('SELECT 1 FROM runs WHERE id = ?').get(spec.runId));
    } catch {
      return false;
    }
  })();
  const inMemoryIdempotency = new Map<string, Record<string, unknown>>();

  const ensurePreMutationSnapshot = (): void => {
    if (!hasPersistedRunRow) return;
    try {
      if (findPreMutationSnapshot(ctx.db, spec.runId)) return;
      createWorkspaceSnapshot({
        db: ctx.db,
        dataDir: ctx.dataDir,
        workspaceSubdir: spec.workspaceSubdir,
        runId: spec.runId,
        label: 'pre-mutation',
      });
    } catch {
      // Snapshotting is best-effort; explicit workspace_checkpoint remains available.
    }
  };

  const checkActiveSkill = (toolName: string, egressHost?: string): string | null => {
    const scope = state.activeSkillScope;
    if (!scope) return null;
    try {
      assertWorkerSkillAuthorized(scope, toolName, egressHost);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : `Skill scope denied tool "${toolName}".`;
    }
  };

  const authorizer = new ActionAuthorizer({
    approvalGate: ctx.approvalGate,
    preapprovalStore: ctx.preapprovalStore,
  });

  const recordWorkerDenial = (
    toolName: string,
    reasonCode: string,
    policy = 'capability_boundary',
    metadata: Readonly<Record<string, unknown>> = {},
  ): void => {
    appendAuditLog(ctx.db, {
      actor: 'worker:builtin',
      plane: 'approval',
      action: 'permission.denied',
      targetRef: spec.runId,
      metadata: {
        run_id: spec.runId,
        tool: toolName,
        reason_code: reasonCode,
        policy,
        ...metadata,
      },
    });
  };

  const localPolicyDenial = (
    toolName: string,
    reasonCode: string,
    options: {
      readonly path?: string | undefined;
      readonly metadata?: Readonly<Record<string, unknown>> | undefined;
      readonly message?: string | undefined;
      readonly agentFeedback?: string | undefined;
      readonly userSummary?: string | undefined;
      readonly extra?: Readonly<Record<string, unknown>> | undefined;
    } = {},
  ): Record<string, unknown> => {
    recordWorkerDenial(toolName, reasonCode, 'capability_boundary', {
      ...(options.path ? { path: options.path.slice(0, 400) } : {}),
      ...(options.metadata ?? {}),
    });
    return buildWorkerPolicyDenialResult({
      reasonCode,
      message: options.message,
      agentFeedback: options.agentFeedback,
      userSummary: options.userSummary,
      extra: options.extra,
    });
  };

  const localPathPolicyDenial = (
    toolName: string,
    err: AiloraError,
    path: string,
  ): Record<string, unknown> => {
    const details = err.details ?? {};
    const reasonCode =
      typeof details['reason_code'] === 'string' && details['reason_code'].trim()
        ? details['reason_code']
        : 'workspace_path_outside';
    return localPolicyDenial(toolName, reasonCode, { path });
  };

  const policyDenialFromError = (
    toolName: string,
    err: AiloraError,
    metadata: Readonly<Record<string, unknown>> = {},
  ): Record<string, unknown> => {
    const details = err.details ?? {};
    const reasonCode =
      typeof details['reason_code'] === 'string' && details['reason_code'].trim()
        ? details['reason_code']
        : 'policy_denied';
    if (details['audited'] !== true) {
      const policy =
        typeof details['policy'] === 'string' && details['policy'].trim()
          ? details['policy'].trim()
          : 'capability_boundary';
      recordWorkerDenial(toolName, reasonCode, policy, {
        ...(typeof details['grant_id'] === 'string' ? { grant_id: details['grant_id'] } : {}),
        ...metadata,
      });
    }
    const extra: Record<string, unknown> =
      typeof details['approval_request'] === 'object' && details['approval_request']
        ? { approval_request: details['approval_request'] }
        : {};
    return buildWorkerPolicyDenialResult({
      reasonCode,
      message: err.message,
      agentFeedback:
        typeof details['agent_feedback'] === 'string' ? details['agent_feedback'] : undefined,
      userSummary:
        typeof details['user_summary'] === 'string' ? details['user_summary'] : undefined,
      extra,
    });
  };

  const pathPolicyDenialFromError = (
    toolName: string,
    err: AiloraError,
    path: string,
  ): Record<string, unknown> =>
    err.code === 'ERR_POLICY_DENIED'
      ? policyDenialFromError(toolName, err, { path: path.slice(0, 400) })
      : localPathPolicyDenial(toolName, err, path);

  const connectorPolicyDenial = (
    toolName: string,
    err: AiloraError,
    metadata: Readonly<Record<string, unknown>> = {},
  ): Record<string, unknown> => {
    const details = err.details ?? {};
    const connector =
      typeof details['connector'] === 'string' && details['connector'].trim()
        ? details['connector'].trim()
        : undefined;
    const mode =
      typeof details['policy'] === 'string' && details['policy'].trim()
        ? details['policy'].trim()
        : undefined;
    recordWorkerDenial(toolName, 'policy_denied', 'connector_policy', {
      ...(connector ? { connector } : {}),
      ...(mode ? { connector_policy: mode } : {}),
      ...metadata,
    });
    return buildWorkerPolicyDenialResult({
      reasonCode: 'policy_denied',
      message: err.message,
    });
  };

  const approvalInvalidDenial = (
    toolName: string,
    err: AiloraError,
    metadata: Readonly<Record<string, unknown>> = {},
  ): Record<string, unknown> => {
    const details = err.details ?? {};
    recordWorkerDenial(toolName, 'approval_invalid', 'approval', {
      ...(typeof details['approval_id'] === 'string'
        ? { approval_id: details['approval_id'].slice(0, 200) }
        : {}),
      ...metadata,
    });
    return buildWorkerPolicyDenialResult({
      reasonCode: 'approval_invalid',
      message: err.message,
    });
  };

  const policyDenialFromCaught = (
    toolName: string,
    err: unknown,
    metadata: Readonly<Record<string, unknown>> = {},
  ): Record<string, unknown> | null => {
    if (!(err instanceof AiloraError)) return null;
    if (err.code === 'ERR_POLICY_DENIED') return policyDenialFromError(toolName, err, metadata);
    if (err.code === 'ERR_APPROVAL_DENIED') {
      return err.details?.['reason_code'] === 'approval_invalid'
        ? approvalInvalidDenial(toolName, err, metadata)
        : connectorPolicyDenial(toolName, err, metadata);
    }
    return null;
  };

  const suspendForApproval = (request: WorkerApprovalRequest): Record<string, unknown> => {
    if (!state.pendingApproval) state.pendingApproval = request;
    ctx.onApprovalRequired?.(request);
    return {
      ok: false,
      needs_approval: true,
      approval_required: true,
      requires_confirmation: true,
      error: `Waiting for your confirmation: ${request.impact_summary}`,
    };
  };

  const suspendForCheckpoint = (pending: PendingCheckpointState): Record<string, unknown> => {
    if (!state.pendingCheckpoint) state.pendingCheckpoint = pending;
    return {
      ok: false,
      awaiting_checkpoint: true,
      needs_checkpoint: true,
      requires_confirmation: true,
      error: `Waiting for your decision: ${pending.request.title}`,
    };
  };

  const suspendForPaymentReconfirm = (
    pending: PendingPaymentReconfirmState,
  ): Record<string, unknown> => {
    if (!state.pendingPaymentReconfirm) state.pendingPaymentReconfirm = pending;
    return {
      ok: false,
      needs_payment_reconfirm: true,
      awaiting_checkpoint: true,
      error: '支付确认已过期，需要重新确认同一笔支付。',
    };
  };

  const suspendForBrowserTakeover = (
    pending: PendingBrowserTakeoverState,
  ): Record<string, unknown> => {
    if (!state.pendingBrowserTakeover) state.pendingBrowserTakeover = pending;
    return {
      ok: false,
      needs_takeover: true,
      session_id: pending.session_id,
      reason: pending.reason,
      error: `Waiting for user takeover on browser session "${pending.session_id}" (${pending.reason}).`,
    };
  };

  const handleSpendOrCheckpointError = (err: unknown): Record<string, unknown> | null => {
    if (!(err instanceof AiloraError)) return null;
    if (err.code === 'ERR_HUMAN_CHECKPOINT_REQUIRED') {
      const parsed = HumanCheckpointRequestSchema.safeParse(err.details?.['checkpoint_request']);
      if (!parsed.success) return null;
      const paymentRaw = err.details?.['payment_request'];
      const paymentRequest =
        paymentRaw && typeof paymentRaw === 'object' && !Array.isArray(paymentRaw)
          ? (paymentRaw as WorkerApprovalRequest)
          : undefined;
      const mergePayment = err.details?.['merge_payment'] === true;
      const spendFingerprint =
        typeof err.details?.['spend_fingerprint'] === 'string'
          ? err.details['spend_fingerprint']
          : undefined;
      return suspendForCheckpoint({
        request: parsed.data,
        ...(paymentRequest ? { payment_request: paymentRequest } : {}),
        ...(mergePayment ? { merge_payment: true } : {}),
        ...(spendFingerprint ? { spend_fingerprint: spendFingerprint } : {}),
      });
    }
    if (err.code === 'ERR_PAYMENT_APPROVAL_EXPIRED') {
      const details = err.details ?? {};
      const checkpointId =
        typeof details['checkpoint_id'] === 'string' ? details['checkpoint_id'] : '';
      const spendFingerprint =
        typeof details['spend_fingerprint'] === 'string' ? details['spend_fingerprint'] : '';
      const spendRaw = details['spend'];
      const paymentRaw = details['payment_request'];
      if (
        checkpointId &&
        spendFingerprint &&
        spendRaw &&
        typeof spendRaw === 'object' &&
        paymentRaw &&
        typeof paymentRaw === 'object'
      ) {
        return suspendForPaymentReconfirm({
          checkpoint_id: checkpointId,
          spend_fingerprint: spendFingerprint,
          spend: spendRaw as CheckpointSpend,
          payment_request: paymentRaw as WorkerApprovalRequest,
          previous_approval_id:
            typeof details['previous_approval_id'] === 'string'
              ? details['previous_approval_id']
              : null,
        });
      }
      return null;
    }
    return null;
  };

  const authorizeOrSetApproval = (request: {
    readonly connector: string;
    readonly destination: string;
    readonly use_case: string;
    readonly impact_summary: string;
    readonly risk_tier: 'low' | 'medium' | 'high';
    readonly detail?: PermissionDetail | undefined;
  }): Record<string, unknown> | null => {
    try {
      const effectiveOriginChannel =
        ctx.originChannel ??
        (typeof spec.metadata?.['origin_channel'] === 'string'
          ? spec.metadata['origin_channel']
          : undefined);
      authorizer.authorize({
        connector: request.connector,
        destination: request.destination,
        use_case: request.use_case,
        run_id: spec.runId,
        ...(ctx.routineId ? { routine_id: ctx.routineId } : {}),
        ...(ctx.permissionMode ? { permission_mode: ctx.permissionMode } : {}),
        ...(effectiveOriginChannel ? { origin_channel: effectiveOriginChannel } : {}),
        risk_tier: request.risk_tier,
        impact_summary: request.impact_summary,
        ...(request.detail ? { detail: request.detail } : {}),
        actor: 'worker:builtin',
      });
      return null;
    } catch (err) {
      const spendSuspended = handleSpendOrCheckpointError(err);
      if (spendSuspended) return spendSuspended;
      if (err instanceof AiloraError && err.code === 'ERR_APPROVAL_REQUIRED') {
        const approvalRequest = err.details?.['approval_request'];
        if (approvalRequest && typeof approvalRequest === 'object') {
          return suspendForApproval(approvalRequest as WorkerApprovalRequest);
        }
      }
      throw err;
    }
  };

  const persistReadHashes = (): void => {
    if (!hasPersistedRunRow) return;
    saveReadHashes(ctx.db, spec.runId, state.readHashes);
  };

  const repairIdempotencyKeyRaw = spec.metadata?.['repair_idempotency_key'];
  const repairIdempotencyKey =
    typeof repairIdempotencyKeyRaw === 'string' && repairIdempotencyKeyRaw.trim()
      ? repairIdempotencyKeyRaw.trim()
      : '';
  // Per-session ordinal slots bind a reserved repair attempt to side-effect tool boundaries.
  // A restarted/replayed attempt starts a fresh session so its first invocation of each tool
  // hits the cached result of the completed call (even if the model varied its arguments or
  // explicit idempotency_key); failed/uncached calls have no cache entry and execute normally.
  const repairToolSequences = new Map<string, number>();

  const toolIdemKey = (
    toolName: string,
    explicitKey: string | undefined,
    material: unknown,
  ): string => {
    if (repairIdempotencyKey) {
      const seq = repairToolSequences.get(toolName) ?? 0;
      repairToolSequences.set(toolName, seq + 1);
      return computeToolIdempotencyKey({
        runId: spec.runId,
        tool: toolName,
        explicitKey: `repair:${repairIdempotencyKey}:${toolName}:${seq}`,
      });
    }
    return computeToolIdempotencyKey({
      runId: spec.runId,
      tool: toolName,
      ...(explicitKey ? { explicitKey } : {}),
      material,
    });
  };

  const wrapUntrustedArtifactText = (text: string, source: string): string => {
    void source;
    return text;
  };

  const cachedIdempotentResult = (
    key: string,
    stillValid: (cached: Record<string, unknown>) => boolean = () => true,
  ): Record<string, unknown> | null => {
    if (!hasPersistedRunRow) {
      const mem = inMemoryIdempotency.get(key);
      if (!mem || !stillValid(mem)) return null;
      return { ...mem, idempotent_replay: true };
    }
    const lookup = lookupToolIdempotency(ctx.db, spec.runId, key);
    if (!lookup.hit || !lookup.result || typeof lookup.result !== 'object') return null;
    const cached = lookup.result as Record<string, unknown>;
    if (!stillValid(cached)) return null;
    return { ...cached, idempotent_replay: true };
  };

  const rememberIdempotentResult = (
    key: string,
    toolName: string,
    result: Record<string, unknown>,
  ): void => {
    if (!hasPersistedRunRow) {
      inMemoryIdempotency.set(key, result);
      return;
    }
    rememberToolIdempotency(ctx.db, spec.runId, key, toolName, result);
  };

  const startStep = (
    name: string,
    capability: string,
    detailMd?: string,
    meta?: Record<string, unknown>,
  ): string | undefined => {
    return ctx.onStepStart?.({
      name,
      capability,
      ...(detailMd ? { detailMd } : {}),
      ...(meta ? { meta } : {}),
    });
  };

  const endStep = (
    stepId: string | undefined,
    name: string,
    capability: string,
    ok: boolean,
    detailMd?: string,
    meta?: Record<string, unknown>,
    keyInput?: unknown,
  ): void => {
    if (!ok) state.writtenContentHashes.clear();
    const toolHash =
      keyInput !== undefined
        ? sha256Hex(`${capability}:${JSON.stringify(keyInput)}`).slice(0, 16)
        : undefined;
    if (ctx.onStepFinish) {
      ctx.onStepFinish({
        ...(stepId ? { stepId } : {}),
        name,
        capability,
        ok,
        ...(detailMd ? { detailMd } : {}),
        ...(meta ? { meta } : {}),
        ...(toolHash ? { toolHash } : {}),
      });
      return;
    }
    ctx.onStepProgress?.({
      name,
      capability,
      ok,
      ...(detailMd ? { detailMd } : {}),
      ...(meta ? { meta } : {}),
      ...(toolHash ? { toolHash } : {}),
    });
  };

  return {
    spec,
    ctx,
    workspaceDir,
    state,
    ...(audioTranscriber ? { audioTranscriber } : {}),
    ...(apiProtocol ? { apiProtocol } : {}),
    ...(modelCapabilities ? { modelCapabilities } : {}),
    ...(spillDir ? { spillDir } : {}),
    ...(mediaScratchDir ? { mediaScratchDir } : {}),
    ...(libraryReader ? { libraryReader } : {}),
    ...(pdfTextExtractor ? { pdfTextExtractor } : {}),
    ...(localAsrRunner ? { localAsrRunner } : {}),
    ...(ffprobeRunner ? { ffprobeRunner } : {}),
    ...(ffmpegKeyframesRunner ? { ffmpegKeyframesRunner } : {}),
    ...(visionFallbackModel ? { visionFallbackModel } : {}),
    ...(onPendingVisualObservation ? { onPendingVisualObservation } : {}),
    authorizer,
    repairIdempotencyKey,
    ensurePreMutationSnapshot,
    checkActiveSkill,
    recordWorkerDenial,
    localPolicyDenial,
    localPathPolicyDenial,
    pathPolicyDenialFromError,
    policyDenialFromError,
    policyDenialFromCaught,
    suspendForApproval,
    suspendForCheckpoint,
    suspendForPaymentReconfirm,
    suspendForBrowserTakeover,
    handleSpendOrCheckpointError,
    authorizeOrSetApproval,
    persistReadHashes,
    toolIdemKey,
    wrapUntrustedArtifactText,
    cachedIdempotentResult,
    rememberIdempotentResult,
    startStep,
    endStep,
  };
}
