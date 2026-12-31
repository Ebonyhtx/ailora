import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_SANDBOX_IMAGE,
  canonicalSpendFingerprint,
  normalizeEmailAddress,
  USER_PAUSE_ABORT_REASON,
  WORKER_HEARTBEAT_INTERVAL_MS,
  type BrowserSessionPort,
  type LlmStreamActivityEvent,
  type ProgressState,
  type SandboxRuntimeStatus,
  type TurnErrorState,
  type WorkerAdapterKind,
} from '@ailora/protocol';
import {
  CheckpointStore,
  PreapprovalStore,
  buildApprovalAutonomyOffers,
  buildSpendCheckpointRequest,
  writeApprovalCardInTx,
  type ApprovalGate,
} from '../approval/index.js';
import {
  deriveBuildProfileCapability,
  type EmailConnector,
  type GitHubConnector,
  type HostHttpConnector,
  type SandboxClientLike,
} from '../capabilities/index.js';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import {
  appendAuditLog,
  appendEventLog,
  ensureGoalWorkspace,
  getRunBriefVersion,
  materializeGoalWorkspace,
  parseAcceptanceCriteriaJson,
  withImmediateTx,
} from '../db/index.js';
import { projectModelText, type ModelGateway } from '../llm/index.js';
import {
  BuiltinGeneralWorkerAdapter,
  WorkerRegistry,
  getNextStepIndex,
  recordWorkerStepRow,
  WorkerRuntimeRegistry,
  wrapBuiltinAdapter,
  containsCspBlockedEval,
  extractCleanBoardHtml,
  generateBoardHtmlDetailed,
  sanitizeBoardHtml,
  terminateActiveSandboxJobsForRun,
  type WorkerDeskBridge,
  type WorkerExecutionContext,
  type WorkerMcpBridge,
  type WorkerRunResult,
  type WorkerSteerMessage,
  type WorkerStreamProgressOptions,
} from '../worker/index.js';
import { WatchObserver } from '../watch/index.js';
import type { RunRow, RunStore } from './checkpointer.js';
import {
  bindRunLiveActivityRegistry,
  unbindRunLiveActivityRegistry,
  wrapGatewayWithLiveActivity,
  type RunLiveActivityRegistry,
} from './live-activity.js';
import {
  ACCEPTANCE_BUDGET_RESUME_DELIVERABLES_KEY,
  ACCEPTANCE_PENDING_GATE_DELIVERABLES_KEY,
  parseBrief,
  persistApprovalBlockedHandoff,
  persistBrowserTakeoverBlockedHandoff,
  persistCheckpointBlockedHandoff,
  recordToolDispatchedVerifierDecision,
  runAcceptancePipeline,
  type AcceptancePresentationCallback,
} from './acceptance/index.js';
import { retirePendingHandoffsForRun } from './acceptance/handoff.js';
import { enqueueSteer } from './signal-bus.js';
import { normalizeRunAgentRole } from './agent-roles.js';
import { ConcurrentRunPool } from './pool.js';
import type { RuntimeProgressCallback } from './progress-events.js';
import {
  BUILT_IN_SOPS,
  executeBuiltInSop,
  lookupBuiltInSop,
  type BuiltInSopCatalogItem,
  type BuiltInSopId,
  type BuiltInSopStep,
  type BuiltInSopStepKind,
} from './run-worker/builtin-sops.js';
import {
  RUN_BUILD_PROFILE_CONTEXT_KEY,
  RUN_PACKAGE_PROFILE_CONTEXT_KEY,
  RUN_SANDBOX_AVAILABLE_CONTEXT_KEY,
  RUN_SANDBOX_EXECUTION_MODE_CONTEXT_KEY,
  combineRunBuildCapability,
  combineRunPackageCapability,
  readStoredFrozenBuildOrLegacyProfile,
  readStoredFrozenSandboxExecutionMode,
  resolveFrozenRunBuildProfile,
  resolveFrozenRunBuildProfileAsync,
  resolveFrozenRunPackageProfile,
  resolveFrozenRunPackageProfileAsync,
  resolveFrozenRunSandboxAvailable,
  resolveFrozenRunSandboxAvailableAsync,
  resolveFrozenRunSandboxExecutionModeAsync,
  type FrozenRunBuildProfile,
  type FrozenRunPackageProfile,
  type FrozenSandboxExecutionMode,
} from './run-worker/frozen-capabilities.js';
import {
  commitGoalRunArtifacts,
  type GoalCommitAttentionCandidate,
  type GoalCommitAttentionGate,
  type GoalRunAutoCommitResult,
} from './run-worker/goal-commit.js';
import {
  loadReplayDeliverables,
  shouldSkipWorkerModelOnApprovedCheckpointResume,
  shouldSkipWorkerModelOnBudgetCheckpointResume,
} from './run-worker/resume-helpers.js';
import {
  createSqliteFallbackDeskBridge,
  formatApprovalCardDestination,
} from './run-worker/sqlite-desk-bridge.js';
import { RouterSignalBus } from './signal-bus.js';

export {
  BUILT_IN_SOPS,
  RUN_BUILD_PROFILE_CONTEXT_KEY,
  RUN_PACKAGE_PROFILE_CONTEXT_KEY,
  RUN_SANDBOX_AVAILABLE_CONTEXT_KEY,
  RUN_SANDBOX_EXECUTION_MODE_CONTEXT_KEY,
  combineRunBuildCapability,
  combineRunPackageCapability,
  commitGoalRunArtifacts,
  containsCspBlockedEval,
  createSqliteFallbackDeskBridge,
  extractCleanBoardHtml,
  formatApprovalCardDestination,
  generateBoardHtmlDetailed,
  readStoredFrozenSandboxExecutionMode,
  resolveFrozenRunBuildProfile,
  resolveFrozenRunBuildProfileAsync,
  resolveFrozenRunPackageProfile,
  resolveFrozenRunPackageProfileAsync,
  resolveFrozenRunSandboxAvailable,
  resolveFrozenRunSandboxAvailableAsync,
  resolveFrozenRunSandboxExecutionModeAsync,
  type FrozenSandboxExecutionMode,
  sanitizeBoardHtml,
  shouldSkipWorkerModelOnApprovedCheckpointResume,
  shouldSkipWorkerModelOnBudgetCheckpointResume,
  type BuiltInSopCatalogItem,
  type BuiltInSopId,
  type BuiltInSopStep,
  type BuiltInSopStepKind,
  type FrozenRunBuildProfile,
  type FrozenRunPackageProfile,
  type GoalCommitAttentionCandidate,
  type GoalCommitAttentionGate,
  type GoalRunAutoCommitResult,
};

export interface RunWorkerOptions {
  readonly dataDir?: string | undefined;
  readonly approvalGate?: ApprovalGate | undefined;
  /** Injected by the composition root so orchestrator code never imports server-steward. */
  readonly attentionGate?: GoalCommitAttentionGate | undefined;
  readonly preapprovalStore?: PreapprovalStore | undefined;
  readonly httpConnector?: HostHttpConnector | undefined;
  readonly githubConnector?: GitHubConnector | undefined;
  readonly sandboxClient?: SandboxClientLike | null | undefined;
  readonly sandboxImage?: string | undefined;
  /**
   * Live readiness getter; evaluated once per Run and frozen in run_context so repairs/resumes
   * keep the same prompt, cache key and tool schema (ADR-0036/ADR-0066).
   */
  readonly sandboxAvailable?: (() => boolean | Promise<boolean>) | undefined;
  /**
   * Full live sandbox/package status getter (ADR-0086); when supplied, both sandbox readiness
   * and controlled package-registry availability are frozen once per Run from the same snapshot.
   */
  readonly sandboxStatus?: (() => SandboxRuntimeStatus | Promise<SandboxRuntimeStatus>) | undefined;
  readonly mcpManager?: WorkerMcpBridge | undefined;
  readonly browserSessionManager?: BrowserSessionPort | undefined;
  readonly emailConnector?: EmailConnector | undefined;
  readonly listConnectorCredentialHandles?: (() => readonly string[]) | undefined;
  readonly deskBridge?: WorkerDeskBridge | undefined;
  readonly workerRegistry?: WorkerRegistry | undefined;
  /** ADR-0071: new Runs execute exclusively through Builtin/Acp/A2a worker runtimes. */
  readonly workerRuntimeRegistry?: WorkerRuntimeRegistry | undefined;
  readonly watchObserver?:
    | (Pick<WatchObserver, 'inspectCarrierFloor'> & {
        readonly resolveLivenessForRun?: ((runId: string, nowIso?: string) => number) | undefined;
      })
    | undefined;
  readonly liveActivityRegistry?: RunLiveActivityRegistry | undefined;
  readonly onLivenessClear?: ((runId: string) => void) | undefined;
  readonly maxConcurrency?: number | undefined;
  readonly onSlotAvailable?: (() => void) | undefined;
  readonly onRunReplyDelivered?: ((runId: string, nowIso: string) => void) | undefined;
  readonly onSkillOutcome?: ((slug: string, ok: boolean) => void) | undefined;
  readonly onPresentation?: AcceptancePresentationCallback | undefined;
  /** Main-owned presentation exit for runtime approval slips (never emitted by worker code). */
  readonly onApprovalPresentation?:
    ((input: Parameters<WorkerDeskBridge['emitApprovalCard']>[0]) => void) | undefined;
  /** Runtime-driven five-state progress events (ADR-0041 §10; fixed state keys only). */
  readonly onProgress?: RuntimeProgressCallback | undefined;
  /** Structured non-bubble system error notice hook (ADR-0061/0089 `chat.error` convention). */
  readonly onTurnError?:
    | ((event: {
        readonly threadId: string;
        readonly runId: string;
        readonly error: TurnErrorState;
      }) => void)
    | undefined;
}

export class RunWorker {
  private readonly dataDir: string;
  private readonly workerRegistry: WorkerRegistry;
  private readonly workerRuntimeRegistry: WorkerRuntimeRegistry;
  private readonly deskBridge: WorkerDeskBridge;
  private readonly signalBus: RouterSignalBus;
  private readonly pool: ConcurrentRunPool;
  private readonly watchObserver: Pick<WatchObserver, 'inspectCarrierFloor'> & {
    readonly resolveLivenessForRun?: ((runId: string, nowIso?: string) => number) | undefined;
  };
  private readonly liveActivityRegistry?: RunLiveActivityRegistry | undefined;
  private readonly onLivenessClear?: ((runId: string) => void) | undefined;

  constructor(
    private readonly db: DatabaseSync,
    private readonly store: RunStore,
    private readonly gateway: ModelGateway,
    private readonly onEventsFlushed?: (() => void) | undefined,
    private readonly options?: RunWorkerOptions | undefined,
  ) {
    this.dataDir = options?.dataDir ?? resolve(process.cwd(), '.ailora-worker-tmp');
    this.workerRegistry = options?.workerRegistry ?? new WorkerRegistry();
    if (!this.workerRegistry.get('builtin')) {
      this.workerRegistry.register(new BuiltinGeneralWorkerAdapter());
    }
    this.workerRuntimeRegistry = options?.workerRuntimeRegistry ?? new WorkerRuntimeRegistry();
    if (!this.workerRuntimeRegistry.get('builtin')) {
      const builtinAdapter =
        this.workerRegistry.get('builtin') ?? new BuiltinGeneralWorkerAdapter();
      this.workerRuntimeRegistry.register(wrapBuiltinAdapter(builtinAdapter));
    }
    this.deskBridge =
      options?.deskBridge ??
      createSqliteFallbackDeskBridge(db, this.dataDir, () => this.onEventsFlushed?.());
    this.signalBus = new RouterSignalBus(db);
    this.pool = new ConcurrentRunPool(
      db,
      store,
      this.signalBus,
      options?.maxConcurrency ?? 3,
      options?.onSlotAvailable,
    );
    this.watchObserver = options?.watchObserver ?? new WatchObserver(db);
    this.liveActivityRegistry = options?.liveActivityRegistry;
    this.onLivenessClear = options?.onLivenessClear;
  }

  private clearLiveActivityAndLiveness(runId: string, nowIso?: string): void {
    this.liveActivityRegistry?.clear(runId);
    try {
      this.watchObserver.resolveLivenessForRun?.(runId, nowIso);
    } catch {
      // Best-effort liveness cleanup; never mask run lifecycle transitions.
    }
    try {
      this.onLivenessClear?.(runId);
    } catch {
      // Best-effort observer callback.
    }
  }

  getPool(): ConcurrentRunPool {
    return this.pool;
  }

  getSignalBus(): RouterSignalBus {
    return this.signalBus;
  }

  /**
   * Reconciles a root worker Run terminated by the watchdog: aborts any lingering worker
   * pool slot and posts one concise, user-visible failure explanation into the delivery thread
   * (idempotent per run_id; never duplicates an already-posted reply) so timeouts/failures
   * never leave only an unread attention capsule (ADR-0086).
   */
  notifyWatchdogFailure(input: {
    readonly run: RunRow;
    readonly failureSummary: string;
    readonly nowIso: string;
  }): void {
    this.pool.cancelRun(input.run.id);
    this.clearLiveActivityAndLiveness(input.run.id, input.nowIso);
    const nowMs = Date.parse(input.nowIso) || Date.now();
    const createdMs = Date.parse(input.run.created_at);
    const leaseMs = input.run.lease_expires_at
      ? Date.parse(input.run.lease_expires_at)
      : Number.NaN;
    const isExpired =
      (Number.isFinite(createdMs) && nowMs - createdMs > input.run.timeout_ms) ||
      (Number.isFinite(leaseMs) && leaseMs <= nowMs);
    retirePendingHandoffsForRun(
      this.db,
      input.run.id,
      input.nowIso,
      isExpired ? 'expired' : 'archive',
    );
    // Suspended awaiting_approval runs have no active pool controller, so cancelRun is a no-op;
    // quiesce retained persistent jobs on every watchdog terminal transition as well.
    void this.quiesceRunSandboxJobs(input.run.id).catch(() => undefined);
    const role = normalizeRunAgentRole(input.run.agent_role);
    if (input.run.parent_run_id || role !== 'worker') return;
    if (input.run.sop_id === 'sop.reminder.deliver') return;
    const existingReply = this.db
      .prepare("SELECT 1 FROM messages WHERE run_id = ? AND role = 'ailora' LIMIT 1")
      .get(input.run.id);
    if (!existingReply) {
      let deliveryThreadId = input.run.thread_id;
      try {
        const metaRow = this.db
          .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
          .get(input.run.id) as { value_json?: unknown } | undefined;
        if (typeof metaRow?.value_json === 'string') {
          const parsed = JSON.parse(metaRow.value_json) as { delivery_thread_id?: unknown };
          if (typeof parsed.delivery_thread_id === 'string' && parsed.delivery_thread_id) {
            const validThread = this.db
              .prepare("SELECT id FROM threads WHERE id = ? AND kind IN ('main','branch')")
              .get(parsed.delivery_thread_id) as { id: string } | undefined;
            if (validThread?.id) deliveryThreadId = validThread.id;
          }
        }
      } catch {
        // fall back to run.thread_id
      }
      this.postRunReplyToThread(
        deliveryThreadId,
        input.run.id,
        input.failureSummary,
        input.nowIso,
        {
          includeDeliverables: false,
          messageRunId: input.run.id,
          acceptanceStatus: 'failed',
        },
      );
    }
    this.emitRunProgress(input.run, 'needs_attention', 'watchdog_failed');
    this.onEventsFlushed?.();
  }

  private emitRunProgress(
    run: Pick<RunRow, 'id' | 'thread_id' | 'agent_role' | 'parent_run_id'>,
    state: ProgressState,
    reason: string,
    options: { readonly terminal?: boolean | undefined } = {},
  ): void {
    if (normalizeRunAgentRole(run.agent_role) === 'verifier') return;
    if (!this.options?.onProgress) return;
    this.options.onProgress({
      threadId: run.thread_id,
      runId: run.id,
      state,
      reason,
      isRoot: !run.parent_run_id,
      ...(options.terminal !== undefined ? { terminal: options.terminal } : {}),
    });
  }

  async drainQueuedRuns(limit = 3): Promise<number> {
    return this.pool.drainOnce(async (run, helpers) => {
      await this.executeRun(run, helpers);
      const latest = this.store.getRunById(run.id);
      return {
        summaryMd: latest?.summary_md
          ? projectModelText(latest.summary_md, { stripXmlTags: true })
          : undefined,
      };
    }, limit);
  }

  /**
   * Explicit cancellation of a run that is not currently executing (for example an
   * approval/checkpoint-suspended run whose persistent jobs were intentionally retained) still
   * quiesces its active persistent sandbox jobs. Failures leave rows active so retry seeding
   * refuses to copy a still-written workspace.
   */
  async quiesceRunSandboxJobs(runId: string): Promise<void> {
    this.clearLiveActivityAndLiveness(runId);
    const runStatusRow = this.db.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as
      { status: string } | undefined;
    if (
      !runStatusRow ||
      runStatusRow.status === 'cancelled' ||
      runStatusRow.status === 'failed' ||
      runStatusRow.status === 'escalated'
    ) {
      retirePendingHandoffsForRun(this.db, runId, new Date().toISOString(), 'archive');
    }
    try {
      await terminateActiveSandboxJobsForRun({
        db: this.db,
        runId,
        ...(this.options?.sandboxClient ? { sandboxClient: this.options.sandboxClient } : {}),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Best-effort; active rows remain fail-closed for seeding.
    }
    try {
      const closed = await this.options?.browserSessionManager?.closeSessionsForRun?.(
        runId,
        'run_cancelled',
      );
      if (closed && closed > 0) {
        this.onEventsFlushed?.();
      }
    } catch {
      // Best-effort browser session cleanup for cancelled runs.
    }
  }

  private async executeRun(
    run: RunRow,
    helpers?: {
      readonly abortSignal?: AbortSignal | undefined;
      readonly drainSteers?: (() => readonly WorkerSteerMessage[]) | undefined;
    },
  ): Promise<void> {
    if (run.agent_role === 'coordinator') {
      // ADR-0047: the coordinator role is retired. Historical coordinator runs are read-only;
      // never execute them as workers and never pick them up again from the durable queue.
      const activeStatuses = new Set([
        'queued',
        'running',
        'awaiting_approval',
        'awaiting_user',
        'paused',
      ]);
      if (activeStatuses.has(run.status) && !helpers?.abortSignal?.aborted) {
        this.store.transitionRun(run.id, 'interrupted', {
          reason: 'legacy_role_retired',
          acceptanceStatus: 'not_applicable',
        });
      }
      this.emitRunProgress(run, 'idle', 'legacy_role_retired', { terminal: true });
      this.clearLiveActivityAndLiveness(run.id);
      this.onEventsFlushed?.();
      return;
    }
    const agentRole = normalizeRunAgentRole(run.agent_role);
    this.emitRunProgress(run, 'working', 'run_started');
    if (run.mode === 'sop' && (run.parent_run_id || agentRole !== 'worker')) {
      // ADR-0040 Phase 1: only root worker runs may enter built-in SOP fast paths
      // (reminders/digest/library workflows write user-visible output or artifacts).
      if (run.status !== 'running') {
        this.store.transitionRun(run.id, 'running', {
          leaseOwner: 'worker-pool',
          leaseExpiresAt: new Date(Date.now() + 180_000).toISOString(),
        });
      }
      this.store.transitionRun(run.id, 'failed', {
        reason: `role_sop_forbidden:${run.parent_run_id ? 'child:' : ''}${agentRole}`,
        acceptanceStatus: 'not_applicable',
      });
      this.emitRunProgress(
        run,
        run.parent_run_id ? 'idle' : 'needs_attention',
        run.parent_run_id ? 'child_failed' : 'run_failed',
        { terminal: true },
      );
      this.clearLiveActivityAndLiveness(run.id);
      this.onEventsFlushed?.();
      return;
    }
    const sopItem = run.sop_id ? lookupBuiltInSop(run.sop_id) : undefined;
    if (run.mode === 'sop' && sopItem) {
      try {
        await executeBuiltInSop(
          {
            db: this.db,
            dataDir: this.dataDir,
            store: this.store,
            gateway: this.gateway,
            ...(this.options?.onPresentation
              ? { onPresentation: this.options.onPresentation }
              : {}),
            emitRunProgress: (targetRun, state, reason, options) => {
              this.emitRunProgress(targetRun, state, reason, options);
            },
            onEventsFlushed: () => {
              this.onEventsFlushed?.();
            },
            postRunReplyToThread: (threadId, runId, text, nowIso, options) => {
              this.postRunReplyToThread(threadId, runId, text, nowIso, options);
            },
          },
          run,
          sopItem,
          helpers,
        );
      } finally {
        this.clearLiveActivityAndLiveness(run.id);
      }
      return;
    }
    await this.executeWithWorkerAdapter(run, helpers);
  }

  private async executeWithWorkerAdapter(
    run: RunRow,
    helpers?: {
      readonly abortSignal?: AbortSignal | undefined;
      readonly drainSteers?: (() => readonly WorkerSteerMessage[]) | undefined;
    },
  ): Promise<void> {
    const leaseExpiresAt = new Date(Date.now() + 180_000).toISOString();
    if (run.status !== 'running') {
      this.store.transitionRun(run.id, 'running', {
        leaseOwner: 'worker-pool',
        leaseExpiresAt,
      });
    } else {
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            'UPDATE runs SET lease_owner = ?, lease_expires_at = ?, updated_at = ? WHERE id = ?',
          )
          .run('worker-pool', leaseExpiresAt, new Date().toISOString(), run.id);
      });
    }
    this.onEventsFlushed?.();

    const checkpoint = this.store.getLatestCheckpoint(run.id);
    const metaRow = this.db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(run.id) as { value_json: string } | undefined;
    let taskMeta: Record<string, unknown> = {};
    if (metaRow) {
      try {
        taskMeta = JSON.parse(metaRow.value_json) as Record<string, unknown>;
      } catch {
        taskMeta = {};
      }
    }
    const intent =
      (typeof taskMeta['intent'] === 'string' && taskMeta['intent']) ||
      (typeof checkpoint?.state['intent'] === 'string' && checkpoint.state['intent']) ||
      run.title;

    let criteria: string[] = parseAcceptanceCriteriaJson(run.acceptance_criteria_json);

    const adapterKind = (run.worker_adapter ?? 'builtin') as WorkerAdapterKind;
    const agentRole = normalizeRunAgentRole(run.agent_role);
    const runGoalRow = this.db
      .prepare('SELECT goal_id, goal_base_rev FROM runs WHERE id = ?')
      .get(run.id) as { goal_id: string | null; goal_base_rev: number | null } | undefined;
    const boundGoalId =
      runGoalRow?.goal_id ??
      (typeof taskMeta['goal_id'] === 'string' && taskMeta['goal_id'] ? taskMeta['goal_id'] : null);
    let boundGoalBaseRev: number | null = runGoalRow?.goal_base_rev ?? null;
    if (boundGoalId && agentRole === 'worker') {
      const snapshot = withImmediateTx(this.db, () =>
        ensureGoalWorkspace(this.db, { goalId: boundGoalId, nowIso: new Date().toISOString() }),
      );
      if (boundGoalBaseRev === null) {
        boundGoalBaseRev = snapshot.head_rev;
        withImmediateTx(this.db, () => {
          this.db
            .prepare('UPDATE runs SET goal_base_rev = ? WHERE id = ? AND goal_base_rev IS NULL')
            .run(boundGoalBaseRev, run.id);
        });
      }
      const snapshotDest = resolveSafeDataPath(
        this.dataDir,
        `tasks/${run.id}/goal-workspace`,
      ).absPath;
      materializeGoalWorkspace(this.db, this.dataDir, {
        goalId: boundGoalId,
        rev: boundGoalBaseRev,
        destinationDir: snapshotDest,
      });
      taskMeta = {
        ...taskMeta,
        goal_id: boundGoalId,
        goal_base_rev: boundGoalBaseRev,
        goal_workspace_snapshot_dir: `tasks/${run.id}/goal-workspace`,
        ...(snapshot.workspace_thread_id
          ? { workspace_thread_id: snapshot.workspace_thread_id }
          : {}),
      };
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            `INSERT INTO run_context (run_id, key, value_json, updated_at)
             VALUES (?, 'task_meta', ?, ?)
             ON CONFLICT(run_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
          )
          .run(run.id, JSON.stringify(taskMeta), new Date().toISOString());
      });
    }
    const deliveryThreadId = (() => {
      const candidate =
        typeof taskMeta['delivery_thread_id'] === 'string' ? taskMeta['delivery_thread_id'] : null;
      if (!candidate) return run.thread_id;
      const row = this.db
        .prepare("SELECT id FROM threads WHERE id = ? AND kind IN ('main','branch')")
        .get(candidate) as { id: string } | undefined;
      return row?.id ?? run.thread_id;
    })();
    if (agentRole !== 'worker' && adapterKind !== 'builtin') {
      // Verifier boundaries are enforced by the built-in role profiles; external execution
      // runtimes have workspace write/exec capabilities and are workers only.
      this.store.transitionRun(run.id, 'failed', {
        reason: `role_adapter_mismatch:${agentRole}:${adapterKind}`,
        acceptanceStatus: 'not_applicable',
      });
      this.onEventsFlushed?.();
      return;
    }
    const adapter = this.workerRuntimeRegistry.get(adapterKind);
    if (!adapter) {
      this.store.transitionRun(run.id, 'failed', {
        reason:
          adapterKind === 'codex' || adapterKind === 'claude_code' || adapterKind === 'http_agent'
            ? `historical_adapter_read_only:${adapterKind}`
            : `Missing runtime ${adapterKind}`,
      });
      return;
    }

    const fallbackAc = new AbortController();
    const abortSignal = helpers?.abortSignal ?? fallbackAc.signal;
    const leaseHeartbeat = setInterval(() => {
      if (abortSignal.aborted) return;
      const now = new Date().toISOString();
      const nextLease = new Date(Date.now() + 180_000).toISOString();
      try {
        withImmediateTx(this.db, () => {
          this.db
            .prepare(
              "UPDATE runs SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND status = 'running'",
            )
            .run(nextLease, now, run.id);
        });
      } catch {
        // Non-fatal if DB closed during shutdown
      }
    }, WORKER_HEARTBEAT_INTERVAL_MS);
    leaseHeartbeat.unref();

    const workspaceSubdir =
      agentRole === 'verifier' &&
      typeof taskMeta['workspace_subdir'] === 'string' &&
      run.parent_run_id !== null &&
      taskMeta['workspace_subdir'] === `tasks/${run.parent_run_id}`
        ? taskMeta['workspace_subdir']
        : `tasks/${run.id}`;
    const buildSpec = () => {
      const latestRun = this.store.getRunById(run.id) ?? run;
      const latestCriteria = parseAcceptanceCriteriaJson(latestRun.acceptance_criteria_json);
      return {
        runId: run.id,
        threadId: run.thread_id,
        traceId: run.trace_id,
        title: latestRun.title,
        intent,
        mode: latestRun.mode,
        sopId: latestRun.sop_id,
        adapter: adapterKind,
        agentRole: normalizeRunAgentRole(latestRun.agent_role),
        acceptanceCriteria: latestCriteria,
        briefVersion: getRunBriefVersion(this.db, run.id),
        workspaceSubdir,
        maxRounds: latestRun.max_rounds,
        maxCostUsd: latestRun.max_cost_usd,
        timeoutMs: latestRun.timeout_ms,
        inputRefs: Array.isArray(taskMeta['input_refs'])
          ? taskMeta['input_refs'].map((r) => String(r))
          : [],
        metadata: {
          ...taskMeta,
          ...(() => {
            try {
              const row = this.db
                .prepare(
                  "SELECT value_json FROM run_context WHERE run_id = ? AND key = 'active_attempt_idempotency_key'",
                )
                .get(run.id) as { value_json: string } | undefined;
              if (!row) return {};
              const parsed = JSON.parse(row.value_json) as { key?: unknown };
              return typeof parsed.key === 'string' && parsed.key.trim()
                ? { repair_idempotency_key: parsed.key.trim() }
                : {};
            } catch {
              return {};
            }
          })(),
        },
      };
    };
    const workerStepContext = {
      db: this.db,
      workerId: run.worker_id ?? run.id,
      deskBridge: this.deskBridge,
    };
    const trackLiveActivity = Boolean(this.liveActivityRegistry && agentRole !== 'verifier');
    const executionStartedAtMs = Date.now();
    let liveLastStreamedBytes = 0;
    let liveStepIndex = 0;
    const workerOnStreamProgress = (event: LlmStreamActivityEvent): void => {
      if (!trackLiveActivity || !this.liveActivityRegistry) return;
      liveStepIndex = event.stepIndex;
      liveLastStreamedBytes = event.streamedBytes;
      this.liveActivityRegistry.record({
        runId: run.id,
        threadId: run.thread_id,
        phase: event.phase,
        stepIndex: event.stepIndex,
        ...(event.toolName !== undefined ? { toolName: event.toolName } : {}),
        streamedBytes: event.streamedBytes,
        elapsedMs: Math.max(event.elapsedMs, Math.max(0, Date.now() - executionStartedAtMs)),
      });
    };
    const workerOnToolExecutionStart = (info: {
      readonly toolName: string;
      readonly toolCallId?: string | undefined;
      readonly input?: unknown;
    }): void => {
      if (!trackLiveActivity || !this.liveActivityRegistry) return;
      this.liveActivityRegistry.record({
        runId: run.id,
        threadId: run.thread_id,
        phase: 'executing_tool',
        stepIndex: liveStepIndex,
        toolName: info.toolName,
        streamedBytes: liveLastStreamedBytes,
        elapsedMs: Math.max(0, Date.now() - executionStartedAtMs),
      });
    };
    const workerGateway =
      trackLiveActivity && this.liveActivityRegistry
        ? wrapGatewayWithLiveActivity(this.gateway, {
            onStreamProgress: workerOnStreamProgress,
            onToolExecutionStart: workerOnToolExecutionStart,
          })
        : this.gateway;
    if (trackLiveActivity && this.liveActivityRegistry) {
      bindRunLiveActivityRegistry(run.id, this.liveActivityRegistry);
      this.liveActivityRegistry.record({
        runId: run.id,
        threadId: run.thread_id,
        phase: 'thinking',
        stepIndex: 0,
        streamedBytes: 0,
        elapsedMs: 0,
      });
    }
    const buildContext = async (): Promise<
      WorkerExecutionContext & WorkerStreamProgressOptions
    > => {
      let cachedLiveStatus: SandboxRuntimeStatus | null | undefined;
      const resolveLiveStatus = async (): Promise<SandboxRuntimeStatus | null> => {
        if (cachedLiveStatus !== undefined) return cachedLiveStatus;
        if (!this.options?.sandboxStatus) {
          cachedLiveStatus = null;
          return null;
        }
        try {
          cachedLiveStatus = await this.options.sandboxStatus();
        } catch {
          cachedLiveStatus = null;
        }
        return cachedLiveStatus;
      };
      const sandboxAvailable = await resolveFrozenRunSandboxAvailableAsync(
        this.db,
        run.id,
        async () => {
          if (this.options?.sandboxStatus) {
            const status = await resolveLiveStatus();
            return status?.sandbox_ready === true;
          }
          if (this.options?.sandboxAvailable) {
            return this.options.sandboxAvailable();
          }
          return Boolean(this.options?.sandboxClient);
        },
      );
      const frozenBuildProfile = this.options?.sandboxStatus
        ? await resolveFrozenRunBuildProfileAsync(this.db, run.id, async () => {
            const status = await resolveLiveStatus();
            return deriveBuildProfileCapability(status);
          })
        : readStoredFrozenBuildOrLegacyProfile(this.db, run.id);
      const frozenExecutionMode = this.options?.sandboxStatus
        ? await resolveFrozenRunSandboxExecutionModeAsync(this.db, run.id, async () => {
            const status = await resolveLiveStatus();
            return status?.execution_mode ?? null;
          })
        : readStoredFrozenSandboxExecutionMode(this.db, run.id);
      const isInboundEmailOrigin = taskMeta['origin_channel'] === 'inbound_email';
      const effectiveBuildCapability = isInboundEmailOrigin
        ? {
            buildProfileAvailable: false,
            packageProfileAvailable: false,
            buildProfileUnavailableCode: 'inbound_email_network_disabled',
            packageProfileUnavailableCode: 'inbound_email_network_disabled',
          }
        : combineRunBuildCapability(sandboxAvailable, frozenBuildProfile);
      return {
        db: this.db,
        dataDir: this.dataDir,
        gateway: workerGateway,
        approvalGate:
          this.options?.approvalGate ??
          ({
            verifyAndConsumeGrant: () => {
              throw new Error('ApprovalGate unavailable');
            },
          } as unknown as ApprovalGate),
        httpConnector: this.options?.httpConnector,
        githubConnector: this.options?.githubConnector,
        sandboxClient: this.options?.sandboxClient ?? undefined,
        sandboxImage: this.options?.sandboxImage ?? DEFAULT_SANDBOX_IMAGE,
        sandboxAvailable,
        ...(frozenExecutionMode ? { sandboxExecutionMode: frozenExecutionMode } : {}),
        ...effectiveBuildCapability,
        mcpManager: this.options?.mcpManager,
        browserSessionManager: this.options?.browserSessionManager,
        emailConnector: this.options?.emailConnector,
        ...(this.options?.listConnectorCredentialHandles
          ? { listConnectorCredentialHandles: this.options.listConnectorCredentialHandles }
          : {}),
        expectedRecipients: (() => {
          if (isInboundEmailOrigin) return [];
          const raw = taskMeta['expected_recipients'];
          if (!Array.isArray(raw)) return [];
          const out: string[] = [];
          for (const item of raw) {
            if (typeof item !== 'string') continue;
            const normalized = normalizeEmailAddress(item);
            if (normalized && !out.includes(normalized)) out.push(normalized);
          }
          return out;
        })(),
        ...(typeof taskMeta['origin_channel'] === 'string' && taskMeta['origin_channel']
          ? { originChannel: taskMeta['origin_channel'] }
          : {}),
        deskBridge: this.deskBridge,
        preapprovalStore: this.options?.preapprovalStore,
        ...(typeof taskMeta['routine_id'] === 'string'
          ? { routineId: taskMeta['routine_id'] }
          : {}),
        permissionMode:
          isInboundEmailOrigin || taskMeta['permission_mode'] === 'ask'
            ? ('ask' as const)
            : ('auto' as const),
        resumedApprovals: this.db
          .prepare(
            `SELECT connector, destination, use_case, scope FROM approvals
           WHERE run_id = ? AND status = 'approved' AND scope = 'once'
             AND consumed_at IS NULL AND expires_at IS NOT NULL AND expires_at > ?
           ORDER BY decided_at DESC LIMIT 5`,
          )
          .all(run.id, new Date().toISOString()) as Array<{
          connector: string;
          destination: string;
          use_case: string;
          scope: 'once' | 'run' | 'always';
        }>,
        resumedCheckpoints: this.db
          .prepare(
            `SELECT id, title, kind, checkpoint_key, status, decision_comment, decided_at
           FROM human_checkpoints
           WHERE run_id = ? AND status IN ('approved', 'changes_requested')
             AND injected_at IS NULL
           ORDER BY decided_at ASC, rowid ASC LIMIT 5`,
          )
          .all(run.id) as Array<{
          id: string;
          title: string;
          kind: 'plan' | 'direction' | 'aesthetic' | 'spend' | 'delivery' | 'custom';
          checkpoint_key: string | null;
          status: 'approved' | 'changes_requested';
          decision_comment: string | null;
          decided_at: string | null;
        }>,
        markCheckpointInjected: (ids: readonly string[]) => {
          new CheckpointStore(this.db).markInjected(ids);
        },
        workerId: run.worker_id ?? run.id,
        briefVersion: getRunBriefVersion(this.db, run.id),
        ...(this.options?.onSkillOutcome ? { onSkillOutcome: this.options.onSkillOutcome } : {}),
        abortSignal,
        ...(trackLiveActivity
          ? {
              onStreamProgress: workerOnStreamProgress,
              onClearLiveActivity: () => {
                this.liveActivityRegistry?.clear(run.id);
              },
            }
          : {}),
        onProgress: (state: ProgressState, reason: string) => {
          this.emitRunProgress(run, state, reason);
        },
        drainSteers: () =>
          helpers?.drainSteers ? helpers.drainSteers() : this.signalBus.drainRunSteers(run.id),
        onRuntimeEvent: (event: import('@ailora/protocol').WorkerRuntimeEvent) => {
          if (event.kind === 'failed') {
            this.emitRunProgress(run, 'working', `runtime_event:${event.code}`);
          }
        },
        ...(adapterKind === 'builtin'
          ? {}
          : {
              onStepProgress: (step: {
                readonly name: string;
                readonly capability: string;
                readonly ok: boolean;
                readonly detailMd?: string | undefined;
                readonly meta?: Record<string, unknown> | undefined;
                readonly toolHash?: string | undefined;
              }) => {
                const idx = getNextStepIndex(this.db, run.id);
                recordWorkerStepRow(
                  workerStepContext,
                  run.id,
                  idx,
                  step.name,
                  step.capability,
                  step.ok,
                  step.toolHash,
                  step.detailMd,
                  step.meta,
                );
                this.emitRunProgress(run, 'working', `step:${step.capability}`);
                if (trackLiveActivity && this.liveActivityRegistry) {
                  this.liveActivityRegistry.record({
                    runId: run.id,
                    threadId: run.thread_id,
                    phase: 'executing_tool',
                    stepIndex: idx,
                    toolName: step.capability,
                    streamedBytes: liveLastStreamedBytes,
                    elapsedMs: Math.max(0, Date.now() - executionStartedAtMs),
                  });
                }
              },
            }),
      };
    };
    const persistSummary = (text: string): void => {
      withImmediateTx(this.db, () => {
        this.db
          .prepare(
            "UPDATE runs SET summary_md = ?, updated_at = ? WHERE id = ? AND status = 'running'",
          )
          .run(projectModelText(text), new Date().toISOString(), run.id);
      });
    };

    let res: WorkerRunResult;
    let roundsSeen = run.current_round ?? 0;
    try {
      const firstContext = await buildContext();
      const resumedCheckpoints = firstContext.resumedCheckpoints ?? [];
      const pendingGateDeliverables = shouldSkipWorkerModelOnApprovedCheckpointResume({
        db: this.db,
        runId: run.id,
        resumedCheckpoints,
      })
        ? loadReplayDeliverables(this.db, run.id, ACCEPTANCE_PENDING_GATE_DELIVERABLES_KEY)
        : null;
      const budgetReplayDeliverables = shouldSkipWorkerModelOnBudgetCheckpointResume({
        db: this.db,
        runId: run.id,
        resumedCheckpoints,
      })
        ? loadReplayDeliverables(this.db, run.id, ACCEPTANCE_BUDGET_RESUME_DELIVERABLES_KEY)
        : null;
      if (!pendingGateDeliverables && !budgetReplayDeliverables) {
        // Any leftover replay payload is stale (e.g. a steer/brief revision arrived); never let
        // it survive into a later resume.
        withImmediateTx(this.db, () => {
          this.db
            .prepare('DELETE FROM run_context WHERE run_id = ? AND key = ?')
            .run(run.id, ACCEPTANCE_BUDGET_RESUME_DELIVERABLES_KEY);
        });
      }
      if (pendingGateDeliverables) {
        firstContext.markCheckpointInjected?.(resumedCheckpoints.map((item) => item.id));
        const latestForSummary = this.store.getRunById(run.id);
        res = {
          status: 'completed',
          summary: latestForSummary?.summary_md ?? '',
          artifacts: pendingGateDeliverables,
          acceptancePassed: true,
        };
        // Consume the suspended-gate snapshot so a stale replay payload can never be reused.
        withImmediateTx(this.db, () => {
          this.db
            .prepare('DELETE FROM run_context WHERE run_id = ? AND key = ?')
            .run(run.id, ACCEPTANCE_PENDING_GATE_DELIVERABLES_KEY);
        });
      } else if (budgetReplayDeliverables) {
        const latestForSummary = this.store.getRunById(run.id);
        res = {
          status: 'completed',
          summary: latestForSummary?.summary_md ?? '',
          artifacts: budgetReplayDeliverables,
          acceptancePassed: true,
        };
        // Consume the replay payload; another budget pause will persist fresh deliverables.
        withImmediateTx(this.db, () => {
          this.db
            .prepare('DELETE FROM run_context WHERE run_id = ? AND key = ?')
            .run(run.id, ACCEPTANCE_BUDGET_RESUME_DELIVERABLES_KEY);
        });
      } else {
        res = await adapter.execute(buildSpec(), firstContext);
      }
      const emitTerminalNonRunningExit = (
        target: Pick<RunRow, 'id' | 'thread_id' | 'agent_role' | 'parent_run_id'>,
        fallbackReason: string,
      ): void => {
        const current = this.store.getRunById(run.id);
        if (
          !current ||
          current.status === 'cancelled' ||
          current.status === 'failed' ||
          current.status === 'escalated'
        ) {
          retirePendingHandoffsForRun(this.db, run.id, new Date().toISOString(), 'archive');
        }
        const terminalFailed =
          current &&
          !current.parent_run_id &&
          agentRole === 'worker' &&
          (current.status === 'failed' || current.status === 'escalated');
        if (terminalFailed) {
          this.emitRunProgress(target, 'needs_attention', 'run_failed');
        } else {
          this.emitRunProgress(target, 'idle', fallbackReason, { terminal: true });
        }
        this.onEventsFlushed?.();
      };
      if (abortSignal.aborted) {
        emitTerminalNonRunningExit(run, 'run_aborted');
        return;
      }
      let latestRun = this.store.getRunById(run.id);
      if (!latestRun || latestRun.status !== 'running') {
        emitTerminalNonRunningExit(run, 'run_no_longer_running');
        return;
      }
      persistSummary(res.summary);
      const activeRun = latestRun;
      criteria = parseAcceptanceCriteriaJson(activeRun.acceptance_criteria_json);

      const handleApprovalInterruption = async (): Promise<boolean> => {
        if (!(res.status === 'interrupted' && res.interruption?.awaiting === 'approval')) {
          return false;
        }
        if (activeRun.parent_run_id || normalizeRunAgentRole(activeRun.agent_role) !== 'worker') {
          // Legacy/defensive (ADR-0040/ADR-0047): under the two-layer model neither workers nor
          // verifiers spawn child runs; a malformed/historical child or non-worker approval
          // interruption never emits user cards or approval rows (fail closed internally) and
          // persists a structured blocked handoff.
          const roleForApproval = normalizeRunAgentRole(activeRun.agent_role);
          persistApprovalBlockedHandoff(this.db, activeRun);
          this.store.transitionRun(run.id, 'failed', {
            reason: activeRun.parent_run_id
              ? `child_approval_forbidden:${roleForApproval}`
              : `role_approval_forbidden:${roleForApproval}`,
            acceptanceStatus: 'not_applicable',
          });
          this.emitRunProgress(
            activeRun,
            activeRun.parent_run_id ? 'idle' : 'needs_attention',
            activeRun.parent_run_id ? 'child_failed' : 'run_failed',
            { terminal: true },
          );
          this.onEventsFlushed?.();
          return true;
        }
        const req = res.interruption!.approval_request;
        const gate = this.options?.approvalGate;
        if (!gate) {
          this.store.transitionRun(run.id, 'failed', {
            reason: 'approval_gate_unavailable',
            acceptanceStatus: 'not_applicable',
          });
          this.emitRunProgress(
            activeRun,
            activeRun.parent_run_id ? 'idle' : 'needs_attention',
            activeRun.parent_run_id ? 'child_failed' : 'run_failed',
            { terminal: true },
          );
          this.onEventsFlushed?.();
          return true;
        }
        let cardMessageId = `msg_${randomUUID()}`;
        let precreated = false;
        let created: ReturnType<typeof gate.createPendingApproval> | undefined;
        const routineId =
          typeof taskMeta['routine_id'] === 'string' ? taskMeta['routine_id'] : undefined;
        if (req.precreated_approval_id) {
          const existing = gate.getById(req.precreated_approval_id);
          if (existing) {
            const cardRow = this.db
              .prepare('SELECT card_message_id FROM approvals WHERE id = ?')
              .get(existing.id) as { card_message_id: string } | undefined;
            if (cardRow) {
              created = existing;
              cardMessageId = cardRow.card_message_id;
              precreated = true;
            }
          }
        }
        if (!created) {
          const approvalDetail = req.detail;
          const offers = buildApprovalAutonomyOffers(this.db, {
            connector: req.connector,
            destination: req.destination,
            use_case: req.use_case,
            risk_tier: req.risk_tier,
            run_id: run.id,
            ...(routineId ? { routine_id: routineId } : {}),
            ...(approvalDetail ? { detail: approvalDetail } : {}),
          });
          created = gate.createPendingApproval({
            runId: run.id,
            cardMessageId,
            connector: req.connector,
            destination: req.destination,
            useCase: req.use_case,
            impactSummary: req.impact_summary,
            scriptPreview: req.script_preview ?? null,
            riskTier: req.risk_tier,
            scope: 'once',
            autonomyOffers: offers,
            ...(approvalDetail ? { actionContext: { ...approvalDetail } } : {}),
          });
        }
        const cardDestination = formatApprovalCardDestination(req.use_case, req.destination);
        const approvalCardInput: Parameters<WorkerDeskBridge['emitApprovalCard']>[0] = {
          threadId: deliveryThreadId,
          runId: run.id,
          cardMessageId,
          approvalId: created.id,
          title: req.impact_summary,
          prompt: req.impact_summary,
          connector: req.connector,
          destination: cardDestination,
          riskTier: req.risk_tier,
          expiresAt: created.expires_at,
          ...(routineId ? { routineId } : {}),
          ...(created.autonomy_offers && created.autonomy_offers.length > 0
            ? { autonomyOffers: created.autonomy_offers }
            : {}),
          useCase: req.use_case,
          ...(req.detail ? { detail: req.detail } : {}),
        };
        persistApprovalBlockedHandoff(this.db, activeRun);
        if (!precreated) {
          this.options?.onApprovalPresentation?.(approvalCardInput);
        }
        this.store.transitionRun(run.id, 'awaiting_approval', {
          reason: 'worker_awaiting_approval',
          currentRound: roundsSeen,
          nextStep: 'awaiting_approval',
          checkpointState: {
            approval_id: created.id,
            awaiting: 'approval',
            approval_request: req,
          },
        });
        this.emitRunProgress(activeRun, 'awaiting_user', 'approval_required');
        this.onEventsFlushed?.();
        return true;
      };

      const denyNonRootHumanInterruption = (
        kind: 'checkpoint' | 'payment_reconfirm' | 'browser_takeover',
      ): boolean => {
        if (!activeRun.parent_run_id && normalizeRunAgentRole(activeRun.agent_role) === 'worker') {
          return false;
        }
        const roleForHuman = normalizeRunAgentRole(activeRun.agent_role);
        persistCheckpointBlockedHandoff(this.db, activeRun);
        this.store.transitionRun(run.id, 'failed', {
          reason: activeRun.parent_run_id
            ? `child_${kind}_forbidden:${roleForHuman}`
            : `role_${kind}_forbidden:${roleForHuman}`,
          acceptanceStatus: 'not_applicable',
        });
        this.emitRunProgress(
          activeRun,
          activeRun.parent_run_id ? 'idle' : 'needs_attention',
          activeRun.parent_run_id ? 'child_failed' : 'run_failed',
          { terminal: true },
        );
        this.onEventsFlushed?.();
        return true;
      };

      const handleCheckpointInterruption = async (
        info: Extract<NonNullable<WorkerRunResult['interruption']>, { awaiting: 'checkpoint' }>,
      ): Promise<boolean> => {
        if (denyNonRootHumanInterruption('checkpoint')) return true;
        const req = info.checkpoint_request;
        const paymentRequest = info.payment_request ?? null;
        const spend = req.spend;
        const fingerprint = req.kind === 'spend' ? canonicalSpendFingerprint(spend ?? {}) : null;
        const fingerprintMatches =
          !info.spend_fingerprint || fingerprint === null || info.spend_fingerprint === fingerprint;
        const completeSpendForMerge = Boolean(
          req.kind === 'spend' &&
          spend?.amount !== undefined &&
          spend.amount > 0 &&
          spend.currency &&
          spend.target,
        );
        const pendingApprovalRow = this.db
          .prepare(
            `SELECT id FROM approvals
             WHERE run_id = ? AND status = 'pending'
               AND (expires_at IS NULL OR expires_at > ?)
             LIMIT 1`,
          )
          .get(run.id, new Date().toISOString()) as { id: string } | undefined;
        const mergePayment = Boolean(
          info.merge_payment &&
          paymentRequest &&
          completeSpendForMerge &&
          fingerprintMatches &&
          paymentRequest.risk_tier === 'high' &&
          (paymentRequest.allowed_scopes?.includes('once') ?? true) &&
          !pendingApprovalRow,
        );
        const store = new CheckpointStore(this.db);
        const cardMessageId = `msg_${randomUUID()}`;
        const created = withImmediateTx(this.db, () => {
          const result = store.createPendingWithCard({
            runId: run.id,
            threadId: deliveryThreadId,
            cardMessageId,
            request: req,
            ...(mergePayment && paymentRequest ? { paymentRequest, mergedPayment: true } : {}),
          });
          persistCheckpointBlockedHandoff(this.db, activeRun, result.checkpoint.id);
          this.store.transitionRun(run.id, 'awaiting_user', {
            reason: 'worker_awaiting_checkpoint',
            currentRound: roundsSeen,
            nextStep: 'awaiting_user',
            checkpointState: {
              awaiting: 'checkpoint',
              checkpoint_id: result.checkpoint.id,
              checkpoint_request: req,
              pending_checkpoint_key: req.checkpoint_key ?? null,
              ...(mergePayment ? { merged_payment: true } : {}),
            },
          });
          return result;
        });
        if (!created.reused) {
          this.onEventsFlushed?.();
        }
        this.emitRunProgress(activeRun, 'awaiting_user', 'checkpoint_required');
        return true;
      };

      const handlePaymentReconfirmInterruption = async (
        info: Extract<
          NonNullable<WorkerRunResult['interruption']>,
          { awaiting: 'payment_reconfirm' }
        >,
      ): Promise<boolean> => {
        if (denyNonRootHumanInterruption('payment_reconfirm')) return true;
        const store = new CheckpointStore(this.db);
        const checkpoint = store.getRowById(info.checkpoint_id);
        if (
          !checkpoint ||
          checkpoint.run_id !== run.id ||
          checkpoint.kind !== 'spend' ||
          checkpoint.status !== 'approved' ||
          checkpoint.consumed_at !== null
        ) {
          this.store.transitionRun(run.id, 'failed', {
            reason: 'payment_checkpoint_invalid',
            acceptanceStatus: 'not_applicable',
          });
          this.emitRunProgress(activeRun, 'needs_attention', 'run_failed', { terminal: true });
          this.onEventsFlushed?.();
          return true;
        }
        const expectedFingerprint =
          checkpoint.spend_fingerprint ?? canonicalSpendFingerprint(info.spend);
        if (info.spend_fingerprint !== expectedFingerprint) {
          // Facts changed: invalidate the stale confirmation and ask for a fresh full merged card.
          return handleCheckpointInterruption({
            awaiting: 'checkpoint',
            checkpoint_request: buildSpendCheckpointRequest(info.spend, {
              impactSummary: info.payment_request.impact_summary,
            }),
            payment_request: info.payment_request,
            merge_payment: true,
            spend_fingerprint: canonicalSpendFingerprint(info.spend),
          });
        }
        const gate = this.options?.approvalGate;
        if (!gate) {
          this.store.transitionRun(run.id, 'failed', {
            reason: 'approval_gate_unavailable',
            acceptanceStatus: 'not_applicable',
          });
          this.emitRunProgress(activeRun, 'needs_attention', 'run_failed', { terminal: true });
          this.onEventsFlushed?.();
          return true;
        }
        const previousApprovalId =
          info.previous_approval_id ?? checkpoint.linked_approval_id ?? null;
        const cardMessageId = `msg_${randomUUID()}`;
        const nowMs = Date.now();
        const createdApproval = withImmediateTx(this.db, () => {
          const approval = gate.createPendingApproval({
            runId: run.id,
            cardMessageId,
            connector: info.payment_request.connector,
            destination: info.payment_request.destination,
            useCase: info.payment_request.use_case,
            impactSummary: info.payment_request.impact_summary,
            scriptPreview: info.payment_request.script_preview ?? null,
            riskTier: 'high',
            scope: 'once',
            checkpointId: checkpoint.id,
            spendFingerprint: expectedFingerprint,
            reissuedFromApprovalId: previousApprovalId,
            nowMs,
          });
          writeApprovalCardInTx(this.db, {
            threadId: deliveryThreadId,
            runId: run.id,
            cardMessageId,
            approvalId: approval.id,
            title: '支付确认已过期',
            prompt: `${info.payment_request.impact_summary}（支付确认已过期，重新确认本次支付：同一目标、金额与币种，15 分钟内有效）`,
            connector: info.payment_request.connector,
            destination: info.payment_request.destination,
            riskTier: 'high',
            scope: 'once',
            expiresAt: approval.expires_at,
            useCase: info.payment_request.use_case,
            scriptPreview: info.payment_request.script_preview ?? null,
            checkpointId: checkpoint.id,
            spendFingerprint: expectedFingerprint,
            paymentReconfirm: true,
            previousApprovalId,
            spend: info.spend,
          });
          store.linkApproval(checkpoint.id, approval.id, nowMs);
          appendAuditLog(this.db, {
            actor: 'system:human-checkpoint',
            plane: 'approval',
            action: 'approval.reissued',
            targetRef: approval.id,
            metadata: {
              run_id: run.id,
              original_approval_id: previousApprovalId,
              checkpoint_id: checkpoint.id,
              spend_fingerprint: expectedFingerprint,
              payment_reconfirm: true,
            },
            timestamp: new Date(nowMs).toISOString(),
          });
          persistApprovalBlockedHandoff(this.db, activeRun);
          this.store.transitionRun(run.id, 'awaiting_approval', {
            reason: 'payment_approval_expired_reconfirm',
            currentRound: roundsSeen,
            nextStep: 'awaiting_approval',
            checkpointState: {
              awaiting: 'approval',
              approval_id: approval.id,
              checkpoint_id: checkpoint.id,
              spend_fingerprint: expectedFingerprint,
              payment_reconfirm: true,
              approval_request: info.payment_request,
            },
          });
          return approval;
        });
        this.emitRunProgress(activeRun, 'awaiting_user', 'approval_required');
        this.onEventsFlushed?.();
        void createdApproval;
        return true;
      };

      const handleBrowserTakeoverInterruption = async (
        info: Extract<
          NonNullable<WorkerRunResult['interruption']>,
          { awaiting: 'browser_takeover' }
        >,
      ): Promise<boolean> => {
        if (denyNonRootHumanInterruption('browser_takeover')) return true;
        const outcome = withImmediateTx(this.db, () => {
          const browserRow = this.db
            .prepare('SELECT state, url FROM browser_sessions WHERE id = ?')
            .get(info.session_id) as { state: string; url: string } | undefined;
          const nowIso = new Date().toISOString();
          if (browserRow?.state === 'agent_control') {
            // Fast-handback race: the user already finished takeover and handed control back
            // before the worker finished yielding. Stay runnable and steer to inspect the page.
            let safeOrigin = '';
            try {
              const parsed = browserRow.url ? new URL(browserRow.url) : null;
              if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
                safeOrigin = parsed.origin;
              }
            } catch {
              safeOrigin = '';
            }
            this.store.requeueRunningForResume(run.id, {
              reason: 'browser_takeover_already_handed_back',
              currentRound: roundsSeen,
              leaseOwner: 'resume_pending',
              leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
              nextStep: 'resume_worker',
              checkpointState: {
                browser_handback: {
                  session_id: info.session_id,
                  ...(safeOrigin ? { origin: safeOrigin } : {}),
                  handed_back_at: nowIso,
                },
              },
              nowIso,
            });
            enqueueSteer(this.db, {
              runId: run.id,
              threadId: activeRun.thread_id,
              instruction: `用户已完成浏览器接管并归还控制权（会话 ${info.session_id}${safeOrigin ? `，站点：${safeOrigin}` : ''}）。请调用 browser(action="snapshot", session_id="${info.session_id}") 检查最新页面状态并继续原任务。`,
              via: 'browser_takeover_handback',
              nowIso,
            });
            return 'resumed' as const;
          }
          if (browserRow?.state === 'closed') {
            this.store.transitionRun(run.id, 'failed', {
              reason: 'browser_session_closed_before_takeover',
              acceptanceStatus: 'not_applicable',
              nowIso,
            });
            return 'closed' as const;
          }
          persistBrowserTakeoverBlockedHandoff(this.db, activeRun, info.session_id);
          this.store.transitionRun(run.id, 'awaiting_user', {
            reason: 'worker_awaiting_browser_takeover',
            currentRound: roundsSeen,
            nextStep: 'awaiting_user',
            checkpointState: {
              awaiting: 'browser_takeover',
              browser_session_id: info.session_id,
              reason: info.reason,
              ...(info.site ? { site: info.site } : {}),
              ...(info.url ? { url: info.url } : {}),
            },
            nowIso,
          });
          return 'awaiting' as const;
        });
        if (outcome === 'resumed') {
          this.emitRunProgress(activeRun, 'working', 'browser_takeover_resumed');
          this.onEventsFlushed?.();
          setImmediate(() => {
            void this.drainQueuedRuns().catch(() => undefined);
          });
          return true;
        }
        if (outcome === 'closed') {
          this.emitRunProgress(activeRun, 'needs_attention', 'run_failed', { terminal: true });
          this.onEventsFlushed?.();
          return true;
        }
        this.emitRunProgress(activeRun, 'awaiting_user', 'browser_takeover_required');
        this.onEventsFlushed?.();
        return true;
      };

      const handleHumanInterruption = async (): Promise<boolean> => {
        if (!(res.status === 'interrupted' && res.interruption)) return false;
        if (res.interruption.awaiting === 'approval') {
          return handleApprovalInterruption();
        }
        if (res.interruption.awaiting === 'checkpoint') {
          return handleCheckpointInterruption(res.interruption);
        }
        if (res.interruption.awaiting === 'payment_reconfirm') {
          return handlePaymentReconfirmInterruption(res.interruption);
        }
        if (res.interruption.awaiting === 'browser_takeover') {
          return handleBrowserTakeoverInterruption(res.interruption);
        }
        return false;
      };

      if (await handleHumanInterruption()) return;

      if (res.status === 'interrupted') {
        res = {
          ...res,
          status: 'failed' as const,
          summary: res.summary || '任务已中断。',
          acceptancePassed: false,
          errorCode: 'ERR_INTERRUPTED',
        };
      }

      if (
        res.status === 'completed' &&
        adapterKind !== 'builtin' &&
        !abortSignal.aborted &&
        parseBrief(activeRun).delivery_mode !== 'conclusion_only'
      ) {
        this.publishUnpublishedArtifacts(run.id, workspaceSubdir, res.artifacts);
      }

      const role = normalizeRunAgentRole(activeRun.agent_role);
      if (role === 'verifier') {
        // Verifier runs are bounded read-only subagents; they never enter the user-facing
        // acceptance/presentation pipeline and never produce user bubbles/cards. Their verdict
        // is persisted as a unified VerificationDecision consumed by the dispatcher.
        const decision = recordToolDispatchedVerifierDecision({
          db: this.db,
          verifierRun: activeRun,
          status:
            res.status === 'completed'
              ? 'completed'
              : res.status === 'cancelled'
                ? 'cancelled'
                : 'failed',
          summary: res.summary ?? '',
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        });
        if (res.status === 'completed' && decision.verdict !== 'unavailable') {
          persistSummary(`verifier_decision:${decision.verdict}`);
          this.store.transitionRun(run.id, 'completed', {
            currentRound: Math.max(1, roundsSeen),
            reason: 'evaluator_completed',
            acceptanceStatus: decision.verdict === 'pass' ? 'verified_pass' : 'failed',
          });
        } else if (res.status === 'cancelled') {
          this.store.transitionRun(run.id, 'cancelled', {
            reason: 'evaluator_cancelled',
            acceptanceStatus: 'not_applicable',
          });
        } else {
          this.store.transitionRun(run.id, 'failed', {
            reason:
              res.errorMessage ??
              (decision.verdict === 'unavailable' ? 'evaluator_unavailable' : 'evaluator_failed'),
            acceptanceStatus: decision.verdict === 'unavailable' ? 'env_unavailable' : 'failed',
          });
        }
        if (activeRun.parent_run_id) {
          withImmediateTx(this.db, () => {
            appendEventLog(this.db, {
              eventType: 'run.updated',
              entityType: 'run',
              entityId: activeRun.parent_run_id!,
              payload: {
                run_id: activeRun.parent_run_id,
                child_run_id: run.id,
                status: res.status,
              },
              createdAt: new Date().toISOString(),
            });
          });
        }
        this.onEventsFlushed?.();
        return;
      }

      const isRoutineRun = Boolean(run.idempotency_key?.startsWith('routine:'));
      const isReminderRun = run.sop_id === 'sop.reminder.deliver';
      const pipelineResult = await runAcceptancePipeline({
        db: this.db,
        dataDir: this.dataDir,
        store: this.store,
        gateway: this.gateway,
        run: activeRun,
        agentRole: 'worker',
        adapter,
        adapterKind,
        executeAttempt: async (attemptOptions) => {
          const spec = buildSpec();
          if (attemptOptions?.idempotencyKey) {
            return adapter.execute(
              {
                ...spec,
                metadata: {
                  ...(spec.metadata ?? {}),
                  repair_idempotency_key: attemptOptions.idempotencyKey,
                },
              },
              await buildContext(),
            );
          }
          return adapter.execute(spec, await buildContext());
        },
        persistSummary,
        res,
        criteria,
        taskMeta,
        workspaceSubdir,
        abortSignal,
        onProgress: (event) => {
          this.emitRunProgress(activeRun, event.state, event.reason, {
            ...(event.terminal !== undefined ? { terminal: event.terminal } : {}),
          });
        },
        watchObserver: this.watchObserver,
        ...(this.options?.browserSessionManager
          ? { browserPort: this.options.browserSessionManager }
          : {}),
        ...(this.options?.sandboxClient ? { sandboxClient: this.options.sandboxClient } : {}),
        ...(this.options?.sandboxImage ? { sandboxImage: this.options.sandboxImage } : {}),
        workerRegistry: this.workerRegistry,
        ...(this.options?.approvalGate ? { approvalGate: this.options.approvalGate } : {}),
        ...(this.options?.onPresentation ? { onPresentation: this.options.onPresentation } : {}),
        isRoutine: isRoutineRun,
        isReminder: isReminderRun,
      });
      roundsSeen += pipelineResult.roundsDelta;
      const goalCommitEligibleAcceptance =
        pipelineResult.acceptanceStatus === 'verified_pass' ||
        pipelineResult.acceptanceStatus === 'surface_only_unverified';
      if (
        boundGoalId &&
        boundGoalBaseRev !== null &&
        agentRole === 'worker' &&
        pipelineResult.runStatus === 'completed' &&
        pipelineResult.res.status === 'completed' &&
        pipelineResult.action === 'deliver' &&
        !pipelineResult.interruption &&
        goalCommitEligibleAcceptance &&
        !abortSignal.aborted &&
        this.store.getRunById(run.id)?.status === 'running'
      ) {
        const alreadyCommitted = this.db
          .prepare(
            `SELECT rev FROM goal_workspace_revisions
             WHERE goal_id = ? AND created_by_run_id = ? LIMIT 1`,
          )
          .get(boundGoalId, run.id) as { rev: number } | undefined;
        if (!alreadyCommitted) {
          commitGoalRunArtifacts({
            db: this.db,
            dataDir: this.dataDir,
            goalId: boundGoalId,
            baseRev: boundGoalBaseRev,
            runId: run.id,
            artifacts: pipelineResult.res.artifacts ?? [],
            summary: pipelineResult.errorState
              ? run.title
              : pipelineResult.presentationText || pipelineResult.res.summary,
            attentionGate: this.options?.attentionGate,
          });
        }
      }
      if (abortSignal.aborted) {
        emitTerminalNonRunningExit(activeRun, 'run_aborted');
        return;
      }
      if (pipelineResult.interruption) {
        res = pipelineResult.interruption;
        latestRun = this.store.getRunById(run.id);
        if (!latestRun || latestRun.status !== 'running') {
          emitTerminalNonRunningExit(activeRun, 'run_no_longer_running');
          return;
        }
        if (await handleHumanInterruption()) return;
        res = {
          ...res,
          status: 'failed' as const,
          summary: res.summary || '任务已中断。',
          acceptancePassed: false,
          errorCode: 'ERR_INTERRUPTED',
        };
      }
      latestRun = this.store.getRunById(run.id);
      if (!latestRun || latestRun.status !== 'running') {
        emitTerminalNonRunningExit(activeRun, 'run_no_longer_running');
        return;
      }
      const nowIso = new Date().toISOString();
      const presentationError = pipelineResult.errorState;
      const finalSummary = pipelineResult.presentationText || pipelineResult.res.summary;
      if (finalSummary && !presentationError) persistSummary(finalSummary);
      const preserveCompletedOnPresentationError =
        pipelineResult.runStatus === 'completed' &&
        pipelineResult.action === 'deliver' &&
        pipelineResult.res.status === 'completed';
      const isBudgetCheckpointPause =
        pipelineResult.safeSummaryKey === 'budget_checkpoint' && !latestRun.parent_run_id;
      let settledStatus: 'completed' | 'paused' | 'cancelled' | 'failed';
      if (
        pipelineResult.runStatus === 'completed' &&
        (!presentationError || preserveCompletedOnPresentationError)
      ) {
        // ADR-0089: a presentation prose failure never retroactively fails an already-completed
        // verified deliverable run; keep the true completion/acceptance status and still deliver
        // deterministic deliverable cards below, while clearing raw worker summary_md so
        // unvetted subagent prose never leaks to Goal/Footprint surfaces.
        this.store.transitionRun(run.id, 'completed', {
          currentRound: Math.max(1, roundsSeen),
          reason: presentationError
            ? 'worker_completed_presentation_unavailable'
            : 'worker_completed',
          acceptanceStatus: pipelineResult.acceptanceStatus,
        });
        settledStatus = 'completed';
        if (presentationError) {
          this.db.prepare('UPDATE runs SET summary_md = ? WHERE id = ?').run('', run.id);
        }
      } else if (isBudgetCheckpointPause) {
        // Hoisted above `presentationError`: a presentation hiccup must never kill a legitimate
        // budget checkpoint pause as `failed`; keep `paused` so the user can add budget and resume.
        this.store.transitionRun(run.id, 'paused', {
          currentRound: Math.max(1, roundsSeen),
          reason: 'budget_checkpoint',
          acceptanceStatus: pipelineResult.acceptanceStatus,
          nextStep: 'resume_worker',
          checkpointState: {
            paused_reason: 'budget_checkpoint',
            paused_at: nowIso,
          },
        });
        settledStatus = 'paused';
        if (presentationError) {
          this.db.prepare('UPDATE runs SET summary_md = ? WHERE id = ?').run('', run.id);
        }
      } else if (presentationError) {
        this.store.transitionRun(run.id, 'failed', {
          currentRound: Math.max(1, roundsSeen),
          reason: 'presentation_unavailable',
          acceptanceStatus:
            pipelineResult.acceptanceStatus === 'env_unavailable' ? 'env_unavailable' : 'failed',
        });
        settledStatus = 'failed';
        this.db.prepare('UPDATE runs SET summary_md = ? WHERE id = ?').run('', run.id);
        retirePendingHandoffsForRun(this.db, run.id, nowIso, 'archive');
      } else if (pipelineResult.res.status === 'cancelled') {
        this.store.transitionRun(run.id, 'cancelled', {
          reason: 'worker_cancelled',
          acceptanceStatus: 'not_applicable',
        });
        settledStatus = 'cancelled';
        retirePendingHandoffsForRun(this.db, run.id, nowIso, 'archive');
      } else {
        this.store.transitionRun(run.id, 'failed', {
          currentRound: Math.max(1, roundsSeen),
          reason: pipelineResult.res.errorMessage ?? 'worker_failed',
          acceptanceStatus: pipelineResult.acceptanceStatus,
        });
        settledStatus = 'failed';
        retirePendingHandoffsForRun(this.db, run.id, nowIso, 'archive');
      }
      const isChildRun = Boolean(latestRun.parent_run_id);
      const rootWorkerRun = !latestRun.parent_run_id && role === 'worker';
      let postedChatReply = false;
      if (
        !presentationError &&
        pipelineResult.deliverToChat &&
        finalSummary &&
        !isReminderRun &&
        rootWorkerRun
      ) {
        this.postRunReplyToThread(deliveryThreadId, run.id, finalSummary, nowIso, {
          includeDeliverables: pipelineResult.includeDeliverables,
          messageRunId: rootWorkerRun ? run.id : null,
          acceptanceStatus: pipelineResult.acceptanceStatus,
        });
        postedChatReply = true;
      } else if (
        presentationError &&
        preserveCompletedOnPresentationError &&
        pipelineResult.includeDeliverables &&
        !isReminderRun &&
        !isRoutineRun &&
        rootWorkerRun
      ) {
        // Deliver deterministic board_preview / delivery_group blocks with zero fabricated prose.
        this.postRunReplyToThread(deliveryThreadId, run.id, '', nowIso, {
          includeDeliverables: true,
          messageRunId: run.id,
          acceptanceStatus: pipelineResult.acceptanceStatus,
        });
        postedChatReply = true;
      }
      if (presentationError && !postedChatReply && !isReminderRun && rootWorkerRun) {
        // ADR-0061/0089: never fabricate an assistant prose bubble on presentation failure; emit
        // a structured non-bubble system error notice (`chat.error` + durable event_log + run_alert)
        // so the chat window never silently swallows the failure.
        this.options?.onTurnError?.({
          threadId: deliveryThreadId,
          runId: run.id,
          error: presentationError,
        });
        withImmediateTx(this.db, () => {
          appendEventLog(this.db, {
            eventType: 'run.updated',
            entityType: 'run',
            entityId: run.id,
            payload: {
              run_id: run.id,
              thread_id: deliveryThreadId,
              status: settledStatus,
              notice_kind: 'chat.error',
              error: {
                code: presentationError.code,
                retryable: presentationError.retryable,
              },
            },
            createdAt: nowIso,
          });
        });
        if (this.options?.attentionGate) {
          try {
            const safeTitle =
              projectModelText(run.title || '这项任务')
                .trim()
                .slice(0, 80) || '这项任务';
            this.options.attentionGate.evaluateAndEnqueue({
              kind: 'run_alert',
              refId: run.id,
              title: isBudgetCheckpointPause
                ? `「${safeTitle}」已到达预算检查点，暂时停在这里，确认追加预算后可继续。`
                : `「${safeTitle}」这次结果没能整理成回复，暂时没有写入对话，请重试。`,
              urgency: 0.8,
              actionability: 0.8,
              requiresExplicitApproval: true,
              dedupeKey: `${isBudgetCheckpointPause ? 'budget_checkpoint_notice' : 'presentation_error'}:${run.id}`,
              nowIso,
            });
          } catch {
            // Best-effort attention alert; never mask run lifecycle settlement.
          }
        }
      }
      if (isChildRun && latestRun.parent_run_id) {
        withImmediateTx(this.db, () => {
          appendEventLog(this.db, {
            eventType: 'run.updated',
            entityType: 'run',
            entityId: latestRun.parent_run_id!,
            payload: {
              run_id: latestRun.parent_run_id,
              child_run_id: run.id,
              status: pipelineResult.res.status,
            },
            createdAt: nowIso,
          });
        });
      }
      if (isChildRun) {
        // Child/subagent outcomes are internal; only root Runs drive user-facing attention states.
        this.emitRunProgress(activeRun, 'idle', 'child_settled', { terminal: true });
      } else {
        const finalKey = pipelineResult.safeSummaryKey;
        if (finalKey === 'budget_checkpoint') {
          this.emitRunProgress(activeRun, 'needs_attention', 'budget_checkpoint');
        } else if (presentationError) {
          this.emitRunProgress(activeRun, 'needs_attention', 'presentation_unavailable');
        } else if (finalKey === 'billing_pause') {
          this.emitRunProgress(activeRun, 'needs_attention', 'billing_pause');
        } else if (finalKey === 'verifier_unavailable' || finalKey === 'env_unavailable') {
          this.emitRunProgress(activeRun, 'needs_attention', 'env_unavailable');
        } else if (finalKey === 'human_changes_requested') {
          this.emitRunProgress(activeRun, 'awaiting_user', 'human_changes_requested');
        } else if (finalKey === 'delivery_failed') {
          this.emitRunProgress(activeRun, 'needs_attention', 'delivery_failed');
        } else if (finalKey === 'needs_user_decision' || finalKey === 'approval_required') {
          this.emitRunProgress(
            activeRun,
            'awaiting_user',
            finalKey === 'approval_required' ? 'approval_required' : 'user_decision_required',
          );
        } else if (pipelineResult.res.status === 'cancelled') {
          this.emitRunProgress(activeRun, 'idle', 'run_cancelled', { terminal: true });
        } else {
          this.emitRunProgress(activeRun, 'idle', 'delivery_complete', { terminal: true });
        }
      }
      this.onEventsFlushed?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : '任务执行异常';
      const pauseAborted = abortSignal.reason === USER_PAUSE_ABORT_REASON;
      let cancelledOrAborted = abortSignal.aborted;
      const failNowIso = new Date().toISOString();
      const safeFailTitle =
        projectModelText(run.title || '这项任务')
          .trim()
          .slice(0, 80) || '这项任务';
      const userFailSummary = `「${safeFailTitle}」执行时遇到异常，已经先停在这里。你可以让我重试，或调整要求后再试。`;
      let transitionedByCatch = false;
      try {
        const current = this.store.getRunById(run.id);
        if (
          current?.status === 'cancelled' ||
          current?.status === 'paused' ||
          current?.status === 'interrupted' ||
          current?.status === 'completed'
        ) {
          cancelledOrAborted = true;
        } else if (current?.status === 'failed' || current?.status === 'escalated') {
          // Watchdog or another terminal failure path already transitioned this run and may
          // have aborted the pool slot; preserve needs_attention instead of clobbering to idle.
          cancelledOrAborted = false;
        }
        if (current && current.status === 'running' && !pauseAborted) {
          persistSummary(userFailSummary);
          this.store.transitionRun(run.id, 'failed', {
            reason: message.slice(0, 300),
            acceptanceStatus: 'failed',
          });
          transitionedByCatch = true;
        }
        if (
          transitionedByCatch &&
          !cancelledOrAborted &&
          !run.parent_run_id &&
          normalizeRunAgentRole(run.agent_role) === 'worker' &&
          run.sop_id !== 'sop.reminder.deliver'
        ) {
          const existingReply = this.db
            .prepare("SELECT 1 FROM messages WHERE run_id = ? AND role = 'ailora' LIMIT 1")
            .get(run.id);
          if (!existingReply) {
            this.postRunReplyToThread(deliveryThreadId, run.id, userFailSummary, failNowIso, {
              includeDeliverables: false,
              messageRunId: run.id,
              acceptanceStatus: 'failed',
            });
          }
        }
      } catch {
        // best-effort terminal transition; never mask the original failure
      }
      if (run.parent_run_id) {
        this.emitRunProgress(run, 'idle', 'child_failed', { terminal: true });
      } else if (cancelledOrAborted) {
        this.emitRunProgress(run, 'idle', 'run_cancelled', { terminal: true });
      } else {
        this.emitRunProgress(run, 'needs_attention', 'run_failed');
      }
      this.onEventsFlushed?.();
    } finally {
      clearInterval(leaseHeartbeat);
      if (trackLiveActivity && this.liveActivityRegistry) {
        unbindRunLiveActivityRegistry(run.id, this.liveActivityRegistry);
      }
      this.liveActivityRegistry?.clear(run.id);
      const finalStatus = this.store.getRunById(run.id)?.status;
      if (finalStatus !== 'running') {
        try {
          this.watchObserver.resolveLivenessForRun?.(run.id);
        } catch {
          // Best-effort liveness cleanup; never mask run lifecycle transitions.
        }
        try {
          this.onLivenessClear?.(run.id);
        } catch {
          // Best-effort observer callback.
        }
      }
      if (finalStatus === 'failed' || finalStatus === 'cancelled' || finalStatus === 'escalated') {
        try {
          retirePendingHandoffsForRun(this.db, run.id, new Date().toISOString(), 'archive');
        } catch {
          // Best-effort handoff cleanup; never mask run lifecycle transitions.
        }
      }
      if (
        finalStatus === 'completed' ||
        finalStatus === 'failed' ||
        finalStatus === 'cancelled' ||
        finalStatus === 'escalated'
      ) {
        const closed = await this.options?.browserSessionManager
          ?.closeSessionsForRun?.(run.id, `run_${finalStatus}`)
          .catch(() => 0);
        if (closed && closed > 0) {
          this.onEventsFlushed?.();
        }
      }
    }
  }

  private publishUnpublishedArtifacts(
    runId: string,
    workspaceSubdir: string,
    artifacts: readonly {
      readonly path: string;
      readonly title: string;
      readonly artifactKind:
        'markdown' | 'table' | 'code_diff' | 'mermaid' | 'html_preview' | 'media' | 'file';
      readonly mimeType: string;
      readonly libraryItemId?: string | undefined;
    }[],
  ): void {
    for (const artifact of artifacts) {
      if (artifact.libraryItemId) continue;
      const rel = artifact.path.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!rel) continue;
      // External adapter artifacts are workspace-relative (a workspace may legitimately
      // contain its own `tasks/notes/result.md`); fall back to legacy data-relative paths
      // only when the workspace-relative candidate does not exist.
      const candidates = [`${workspaceSubdir}/${rel}`, rel];
      try {
        let resolved: ReturnType<typeof resolveSafeDataPath> | null = null;
        for (const candidate of candidates) {
          const probe = resolveSafeDataPath(this.dataDir, candidate);
          if (existsSync(probe.absPath) && statSync(probe.absPath).isFile()) {
            resolved = probe;
            break;
          }
        }
        if (!resolved) continue;
        const bytes = readFileSync(resolved.absPath);
        this.deskBridge.publishLibraryItem({
          runId,
          title: artifact.title,
          artifactKind: artifact.artifactKind,
          mimeType: artifact.mimeType,
          bytes,
          tags: ['worker_deliverable', 'external_adapter'],
          sourcePath: rel,
        });
      } catch {
        // Missing or inaccessible external artifacts are skipped without breaking the reply.
      }
    }
    this.deskBridge.flushEvents();
  }

  private runHasDeliverables(runId: string): boolean {
    const row = this.db
      .prepare(
        `WITH RECURSIVE run_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
         )
         SELECT 1 AS present
         FROM library_items li
         WHERE li.source_run_id IN (SELECT id FROM run_tree) AND li.deleted_at IS NULL
         LIMIT 1`,
      )
      .get(runId) as { present: number } | undefined;
    return Boolean(row);
  }

  private readRunTaskKind(runId: string): string {
    const taskMetaRow = this.db
      .prepare("SELECT value_json FROM run_context WHERE run_id = ? AND key = 'task_meta'")
      .get(runId) as { value_json: string } | undefined;
    try {
      const parsed = JSON.parse(taskMetaRow?.value_json ?? '{}') as {
        task_kind?: unknown;
      };
      return typeof parsed.task_kind === 'string' ? parsed.task_kind : '';
    } catch {
      return '';
    }
  }

  private loadRunDeliveryLedger(runId: string, includeDeliverables: boolean) {
    const libRowsAll = this.db
      .prepare(
        `WITH RECURSIVE run_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
         )
         SELECT li.id, li.title, li.artifact_kind, li.mime_type, li.bytes, li.created_at,
                r.worker_label AS worker_label
         FROM library_items li
         JOIN runs r ON r.id = li.source_run_id
         WHERE li.source_run_id IN (SELECT id FROM run_tree) AND li.deleted_at IS NULL
         ORDER BY li.created_at DESC`,
      )
      .all(runId) as Array<{
      id: string;
      title: string;
      artifact_kind: string;
      mime_type: string;
      bytes: number;
      created_at: string;
      worker_label: string | null;
    }>;
    // Reopened attempts may publish another copy of the same file. Deliver only the newest
    // version per title/worker so the chat card list matches the final result.
    const seenDeliverables = new Set<string>();
    const libRows = [...libRowsAll]
      .filter((row) => {
        const key = `${row.worker_label ?? ''}::${row.title}`;
        if (seenDeliverables.has(key)) return false;
        seenDeliverables.add(key);
        return true;
      })
      .sort((a, b) => a.created_at.localeCompare(b.created_at));

    const boardRows = includeDeliverables
      ? (this.db
          .prepare(
            `WITH RECURSIVE run_tree(id) AS (
               SELECT ?
               UNION ALL
               SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
             )
             SELECT b.id, b.slug, b.title, b.entry_library_item_id, b.config_json
             FROM boards b
             LEFT JOIN library_items li ON li.id = b.entry_library_item_id
             WHERE b.deleted_at IS NULL
               AND (
                 (li.deleted_at IS NULL AND li.source_run_id IN (SELECT id FROM run_tree))
                 OR b.source_run_id IN (SELECT id FROM run_tree)
               )
             ORDER BY b.updated_at ASC`,
          )
          .all(runId) as Array<{
          id: string;
          slug: string;
          title: string;
          entry_library_item_id: string | null;
          config_json: string;
        }>)
      : [];

    const boardEntryLibIds = new Set(
      boardRows
        .map((b) => b.entry_library_item_id)
        .filter((v): v is string => typeof v === 'string' && v.length > 0),
    );
    const deliveryRows = includeDeliverables
      ? libRows.filter((li) => !boardEntryLibIds.has(li.id))
      : [];
    return { libRows, boardRows, boardEntryLibIds, deliveryRows };
  }

  private postRunReplyToThread(
    threadId: string,
    runId: string,
    text: string,
    nowIso = new Date().toISOString(),
    options: {
      readonly includeDeliverables?: boolean | undefined;
      readonly messageRunId?: string | null | undefined;
      readonly acceptanceStatus?: string | undefined;
    } = {},
  ): void {
    const includeDeliverables = options.includeDeliverables !== false;
    const messageRunId = options.messageRunId === undefined ? runId : options.messageRunId;
    // Only mark blocks when automatic verification could not run; the card stays visible but
    // carries an honest pending-check badge instead of pretending `verified_pass`.
    const pendingCheck =
      options.acceptanceStatus === 'env_unavailable'
        ? { acceptance_status: 'env_unavailable' as const }
        : {};
    const { boardRows, deliveryRows } = this.loadRunDeliveryLedger(runId, includeDeliverables);
    const runIntentRows = this.db
      .prepare(
        `WITH RECURSIVE run_tree(id) AS (
           SELECT ?
           UNION ALL
           SELECT r.id FROM runs r JOIN run_tree t ON r.parent_run_id = t.id
         )
         SELECT title FROM runs WHERE id IN (SELECT id FROM run_tree)`,
      )
      .all(runId) as Array<{ title: string }>;
    const runIntents = runIntentRows.map((row) => row.title.trim()).filter(Boolean);
    const boardBlocks = boardRows.map((b) => {
      let summary: string | undefined;
      let presentationSurface: 'app_bundle' | undefined;
      try {
        const cfg = JSON.parse(b.config_json) as Record<string, unknown>;
        if (cfg['presentation_surface'] === 'app_bundle') presentationSurface = 'app_bundle';
        const rawSummary = typeof cfg['summary'] === 'string' ? cfg['summary'].trim() : '';
        const looksLikeTaskPrompt =
          rawSummary.length > 120 ||
          /[\r\n]/.test(rawSummary) ||
          runIntents.some(
            (intent) => intent.includes(rawSummary) || rawSummary.includes(intent.slice(0, 60)),
          );
        if (rawSummary && !looksLikeTaskPrompt) {
          summary = rawSummary.slice(0, 220);
        }
      } catch {
        // ignore malformed config_json
      }
      return {
        type: 'board_preview' as const,
        board_id: b.id,
        slug: b.slug,
        title: b.title,
        ...(b.entry_library_item_id ? { library_item_id: b.entry_library_item_id } : {}),
        ...(summary ? { summary } : {}),
        ...(presentationSurface ? { presentation_surface: presentationSurface } : {}),
        ...pendingCheck,
      };
    });
    const deliveryGroup =
      deliveryRows.length > 0
        ? {
            type: 'delivery_group' as const,
            group_id: `dg_${runId}`,
            run_id: runId,
            ...pendingCheck,
            items: deliveryRows.map((li) => ({
              library_item_id: li.id,
              title: li.title,
              kind: li.artifact_kind,
              mime_type: li.mime_type,
              bytes: li.bytes,
              ...(typeof li.worker_label === 'string' ? { worker_label: li.worker_label } : {}),
            })),
          }
        : null;
    const blocks = [...boardBlocks, ...(deliveryGroup ? [deliveryGroup] : [])];
    const trimmedText = projectModelText(text.trim());
    const outgoing: Array<{
      readonly text: string;
      readonly blocks?: typeof blocks | undefined;
    }> = [];
    if (trimmedText) {
      outgoing.push({ text: trimmedText });
    }
    if (includeDeliverables && blocks.length > 0) {
      outgoing.push({
        text: '',
        blocks,
      });
    }
    if (outgoing.length === 0 && trimmedText) {
      outgoing.push({ text: trimmedText });
    }
    if (outgoing.length === 0) return;

    const baseMs = Date.parse(nowIso) || Date.now();
    withImmediateTx(this.db, () => {
      outgoing.forEach((item, index) => {
        const msgId = `msg_${randomUUID()}`;
        const createdAt = new Date(baseMs + index).toISOString();
        const contentPayload = {
          text: item.text,
          ...(item.blocks ? { blocks: item.blocks } : {}),
        };
        this.db
          .prepare(
            `INSERT INTO messages (
               id, thread_id, role, content_json, client_mutation_id, run_id, unread, created_at
             ) VALUES (?, ?, 'ailora', ?, NULL, ?, 1, ?)`,
          )
          .run(msgId, threadId, JSON.stringify(contentPayload), messageRunId, createdAt);
        appendEventLog(this.db, {
          eventType: 'message.created',
          entityType: 'message',
          entityId: msgId,
          payload: {
            message_id: msgId,
            thread_id: threadId,
            role: 'ailora',
            run_id: messageRunId,
          },
          createdAt,
        });
      });
      const lastCreatedAt = new Date(baseMs + outgoing.length - 1).toISOString();
      this.db
        .prepare('UPDATE threads SET updated_at = ? WHERE id = ?')
        .run(lastCreatedAt, threadId);
    });
    this.options?.onRunReplyDelivered?.(
      runId,
      new Date(baseMs + outgoing.length - 1).toISOString(),
    );
  }
}
