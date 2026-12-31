import { createHash } from 'node:crypto';
import {
  USER_PAUSE_ABORT_REASON,
  type LlmStreamActivityEvent,
  type SubagentRole,
} from '@ailora/protocol';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import {
  ackBriefRevision,
  formatBriefRevisionPrompt,
  getBriefRevisionStatus,
  listRunPlanSteps,
  withImmediateTx,
} from '../db/index.js';
import type {
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerRunResult,
  WorkerTaskSpec,
} from './adapter.js';
import type { AcceptanceResultRecord } from './acceptance.js';
import { createBuiltinWorkerTools, type WorkerToolsSessionState } from './builtin-tools.js';
import {
  buildContextCompaction,
  buildResumeContextSection,
  estimateMessagesTokens,
  resolveBoundContextWindow,
  resolveWorkerCompactionThresholds,
} from './context-compaction.js';
import { estimateSerializedToolsTokens, executeCleanRoomEvaluator } from './evaluator/agent.js';
import {
  buildToolTranscript,
  getMaxStepIndex,
  getNextStepIndex,
  getWorkspaceVersion,
  saveLoopState,
  takeAcceptanceFeedback,
} from './run-state.js';
import { terminateActiveSandboxJobsForRun } from './sandbox-jobs.js';
import { executeAvatarPackSkill } from './skills/avatar-pack.js';
import {
  appendRoundPrefacesToMessages,
  compactPersistentMessages,
  initializeWorkerMessages,
  mergePartialResponseMessagesOnError,
  resolveTransientRoundRecoveryDelayMs,
  savePersistedWorkerConversation,
  sleepForTransientRecovery,
  type CompactPersistentMessagesOptions,
} from './worker-conversation.js';
import {
  completeWorkerRun,
  computeWorkspaceFingerprint,
  ensureCollectionDeliverablePublished,
  handlePendingWorkerInterruption,
  sanitizeWorkerSummary,
} from './worker-deliverables.js';
import {
  buildBuiltinWorkerSystemPrefix,
  buildEmptyRoundPreface,
  buildInitialWorkerPromptContext,
  buildRoundLoopBreakerPreface,
  buildUnpersistedRoundPrefaces,
  formatExistingAppHtmlBlock,
  formatWorkerBrowserRuntimeSection,
} from './worker-prompts.js';
import {
  executeBuiltInSopTask,
  executeInteractiveAppPipeline,
  looksLikeAvatarIntent,
  looksLikeInteractiveAppIntent,
} from './worker-sop-pipelines.js';
import {
  createWorkerLoopGuardState,
  createWorkerStepJournalCallbacks,
  evaluateWorkerRoundProgress,
  recordCheckpointRow,
  recordWorkerStepRow,
  resetWorkerLoopGuardState,
  type CapabilityBlockBaseline,
  type WorkerStepRecordContext,
} from './worker-step-journal.js';

export {
  buildBuiltinWorkerSystemPrefix,
  compactPersistentMessages,
  ensureCollectionDeliverablePublished,
  formatExistingAppHtmlBlock,
  formatWorkerBrowserRuntimeSection,
  recordWorkerStepRow,
  sanitizeWorkerSummary,
  savePersistedWorkerConversation,
};
export type { CompactPersistentMessagesOptions, WorkerStepRecordContext };

export interface WorkerStreamProgressOptions {
  readonly onStreamProgress?: ((event: LlmStreamActivityEvent) => void) | undefined;
  readonly onClearLiveActivity?: (() => void) | undefined;
  readonly transientRecoveryBackoffMs?: readonly number[] | undefined;
}

/**
 * Peer-equal Built-in General Agent (`worker_adapter = 'builtin'`) equipped with
 * 17 universal core tools, checkpointed ReAct execution, mid-flight steer injection,
 * and integrated domain playbooks for interactive micro-apps & companion avatars.
 */
export class BuiltinGeneralWorkerAdapter implements WorkerAdapter {
  readonly kind = 'builtin' as const;
  readonly label = 'Ailora Built-in General Worker';

  isAvailable(): boolean {
    return true;
  }

  async execute(
    spec: WorkerTaskSpec,
    ctx: WorkerExecutionContext & WorkerStreamProgressOptions,
  ): Promise<WorkerRunResult> {
    let keepJobsForUserResume = false;
    try {
      try {
        const result = await this.executeCore(spec, ctx);
        this.recordActiveSkillOutcome(spec, ctx, result);
        // Approval/checkpoint suspensions and user pauses are resumable runs: keep their
        // persistent jobs alive until the user resumes or the broker TTL expires. Terminal/
        // failed/cancelled runs quiesce.
        keepJobsForUserResume =
          (result.status === 'interrupted' && Boolean(result.interruption)) ||
          this.isUserPauseInterruption(spec.runId, ctx);
        return result;
      } catch (error) {
        // A real pause aborts an in-flight model call (AI SDK rejects with AbortError);
        // retain jobs for resumable pause even though executeCore rejected instead of returning.
        keepJobsForUserResume = this.isUserPauseInterruption(spec.runId, ctx);
        throw error;
      }
    } finally {
      if (!keepJobsForUserResume) {
        await terminateActiveSandboxJobsForRun({
          db: ctx.db,
          runId: spec.runId,
          ...(ctx.sandboxClient ? { sandboxClient: ctx.sandboxClient } : {}),
          signal: AbortSignal.timeout(5_000),
        }).catch(() => undefined);
      }
    }
  }

  private isUserPauseInterruption(runId: string, ctx: WorkerExecutionContext): boolean {
    let durableStatus: string | undefined;
    try {
      const row = ctx.db.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as
        { status?: string } | undefined;
      durableStatus = row?.status;
    } catch {
      // Fall through to the explicit abort reason marker.
    }
    if (
      durableStatus === 'completed' ||
      durableStatus === 'failed' ||
      durableStatus === 'escalated' ||
      durableStatus === 'cancelled'
    ) {
      return false;
    }
    if (ctx.abortSignal.reason === USER_PAUSE_ABORT_REASON) return true;
    return durableStatus === 'paused';
  }

  private recordActiveSkillOutcome(
    spec: WorkerTaskSpec,
    ctx: WorkerExecutionContext,
    result: WorkerRunResult,
  ): void {
    if (!ctx.onSkillOutcome) return;
    // Pause/interrupt/cancel unwind paths are not terminal outcomes of the task; recording
    // them would unfairly penalize a skill that never got to finish. Only completed/failed
    // runs count toward skill quality.
    if (result.status !== 'completed' && result.status !== 'failed') return;
    try {
      const row = ctx.db
        .prepare(
          "SELECT value_json FROM run_context WHERE run_id = ? AND key = 'active_skill_slug'",
        )
        .get(spec.runId) as { value_json: string } | undefined;
      if (!row) return;
      const parsed = JSON.parse(row.value_json) as { slug?: unknown };
      if (typeof parsed.slug !== 'string' || !parsed.slug) return;
      const ok = result.status === 'completed' && result.acceptancePassed !== false;
      ctx.onSkillOutcome(parsed.slug, ok);
    } catch {
      // Never let bookkeeping break task completion.
    }
  }

  private async executeCore(
    spec: WorkerTaskSpec,
    ctx: WorkerExecutionContext & WorkerStreamProgressOptions,
  ): Promise<WorkerRunResult> {
    if (ctx.abortSignal.aborted) {
      return {
        status: 'cancelled',
        summary: '任务在启动前已取消。',
        artifacts: [],
        acceptancePassed: false,
      };
    }

    const role: SubagentRole = spec.agentRole ?? 'worker';
    // ADR-0069 Phase 3: verifier role is the Clean-Room Evaluator with its own loop/prompt,
    // isolated artifact snapshot, elastic budget, fuses and terminal submit_verdict.
    if (role === 'verifier') {
      return executeCleanRoomEvaluator(spec, ctx);
    }

    // 1. Built-in Digest / Periodic SOP fast execution
    if (spec.mode === 'sop' && spec.sopId) {
      return executeBuiltInSopTask(spec, ctx);
    }

    // 2. Avatar pack domain skill
    if (looksLikeAvatarIntent(spec)) {
      const styleNote = spec.intent.replace(/^.*?(?:改成|换成|生成)\s*/i, '').trim() || spec.title;
      const res = await executeAvatarPackSkill(
        {
          styleNote,
          traceId: spec.traceId,
          runId: spec.runId,
        },
        ctx,
      );
      recordWorkerStepRow(ctx, spec.runId, 0, res.summary, 'skill.avatar_pack', res.ok);
      recordCheckpointRow(ctx, spec.runId, 0, JSON.stringify(res), null);
      return {
        status: res.ok ? 'completed' : 'failed',
        summary: res.summary,
        artifacts: [],
        acceptancePassed: res.ok,
        ...(res.ok ? {} : { errorMessage: res.summary }),
      };
    }

    // 3. Dedicated reliable Interactive Micro-App pipeline (with Playwright/DOM smoke verify)
    if (looksLikeInteractiveAppIntent(spec)) {
      return executeInteractiveAppPipeline(spec, ctx, (effectiveSpec, pipelineCtx, opts) =>
        this.executeGeneralReActLoop(effectiveSpec, pipelineCtx, opts),
      );
    }

    // 4. General Autonomous ReAct Worker over 17 core tools
    return this.executeGeneralReActLoop(spec, ctx);
  }

  private async executeGeneralReActLoop(
    spec: WorkerTaskSpec,
    ctx: WorkerExecutionContext & WorkerStreamProgressOptions,
    options: { readonly appMode?: boolean | undefined } = {},
  ): Promise<WorkerRunResult> {
    const appMode = Boolean(options.appMode);
    const workspaceDir = resolveSafeDataPath(ctx.dataDir, spec.workspaceSubdir).absPath;
    const priorTranscript = buildToolTranscript(ctx.db, spec.runId, {
      maxEntries: 12,
      maxChars: 5_000,
    });
    let lastProjectedStepIndex = getMaxStepIndex(ctx.db, spec.runId);
    const feedback = takeAcceptanceFeedback(ctx.db, spec.runId);
    const role: SubagentRole = spec.agentRole ?? 'worker';
    const stepIndexRef = { current: getNextStepIndex(ctx.db, spec.runId) };
    let activeRound = 0;
    recordWorkerStepRow(
      ctx,
      spec.runId,
      stepIndexRef.current++,
      '已开始',
      'worker.start',
      true,
      undefined,
      `开始办理「${spec.title}」\n\n${spec.intent}`,
    );

    const guard = createWorkerLoopGuardState();
    let sessionState: WorkerToolsSessionState | null = null;
    const captureCapabilityBlockBaseline = (): CapabilityBlockBaseline => ({
      stepIndex: getMaxStepIndex(ctx.db, spec.runId),
      workspaceVersion: getWorkspaceVersion(ctx.db, spec.runId),
      workspaceFingerprint: computeWorkspaceFingerprint(workspaceDir),
      deliverablesCount: sessionState?.deliverables.length ?? 0,
    });

    const { tools, state } = createBuiltinWorkerTools(
      spec,
      {
        ...ctx,
        repairAttempt: feedback !== null,
        ...createWorkerStepJournalCallbacks({
          ctx,
          runId: spec.runId,
          stepIndexRef,
          getActiveRound: () => activeRound,
        }),
      },
      {
        onCapabilityBlocked: () => {
          guard.capabilityBlockBaseline = captureCapabilityBlockBaseline();
        },
      },
    );
    sessionState = state;

    if (appMode) {
      // ADR-0069/ADR-0088: do NOT lock appMode to the interactive-app skill allowlist. Multi-file
      // and bundled app builds legitimately need shell, shell_job_*, git, and workspace_* tools;
      // keeping activeSkillScope null exposes the full worker toolbox safely.
      // Persist the implicit skill slug only for SkillSteward outcome attribution.
      try {
        withImmediateTx(ctx.db, () => {
          ctx.db
            .prepare(
              `INSERT INTO run_context (run_id, key, value_json, updated_at)
               VALUES (?, 'active_skill_slug', ?, ?)
               ON CONFLICT(run_id, key) DO UPDATE SET
                 value_json = excluded.value_json, updated_at = excluded.updated_at`,
            )
            .run(spec.runId, JSON.stringify({ slug: 'interactive-app' }), new Date().toISOString());
        });
      } catch {
        // Best-effort outcome attribution; never block app execution.
      }
    }

    const hasModel = ctx.gateway.isTierReady('deep') || ctx.gateway.isTierReady('balanced');
    if (!hasModel) {
      const summary = `任务「${spec.title}」已准备就绪，配置大模型后即可由通用执行引擎自主运行。`;
      recordWorkerStepRow(
        ctx,
        spec.runId,
        stepIndexRef.current,
        '等待可用模型配置',
        'worker.init',
        false,
      );
      return {
        status: 'failed',
        summary,
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_LLM_UNCONFIGURED',
        errorMessage: summary,
      };
    }

    const acceptanceRecordRef: { current: AcceptanceResultRecord | null } = { current: null };
    const complete = (
      summaryRaw: string,
      round: number,
      forceAcceptancePassed = true,
    ): Promise<WorkerRunResult> =>
      completeWorkerRun({
        spec,
        ctx,
        state,
        appMode,
        summaryRaw,
        round,
        forceAcceptancePassed,
        stepIndexRef,
        acceptanceRecordRef,
      });

    const promptCtx = buildInitialWorkerPromptContext({
      spec,
      ctx,
      role,
      appMode,
      feedback,
      priorTranscript,
    });
    const repoMapState = {
      fingerprint: promptCtx.initialRepoMapFingerprint,
      version: promptCtx.initialRepoMapVersion,
    };
    const hasCheckpointDecision = role === 'worker' && promptCtx.checkpointDecisionIds.length > 0;
    const initialized = initializeWorkerMessages({
      db: ctx.db,
      spec,
      role,
      lastProjectedStepIndex,
      introLines: promptCtx.introLines,
      preloadedExistingHtml: promptCtx.preloadedExistingHtml,
      existingHtmlRel: promptCtx.existingHtmlRel,
      feedback,
      approvalNoteLines: promptCtx.approvalNoteLines,
      checkpointDecisionBlock: promptCtx.checkpointDecisionBlock,
    });
    const { messages, persistedConversation } = initialized;
    let sentMessageCount = initialized.sentMessageCount;
    let carryToolMessages = initialized.carryToolMessages;
    let checkpointInjectionMarked = false;
    let pendingTranscript = '';
    const persistConversation = (): void => {
      savePersistedWorkerConversation(ctx.db, spec, role, messages);
    };

    const briefStatusAtStart = getBriefRevisionStatus(ctx.db, spec.runId);
    let ackedBriefVersion = briefStatusAtStart.acked_version;
    if (!persistedConversation && briefStatusAtStart.latest_version > ackedBriefVersion) {
      const initialAckNote = `brief v${briefStatusAtStart.latest_version} received in fresh task context; affects_current_step=false; rollback_required=false`;
      ackBriefRevision({
        db: ctx.db,
        runId: spec.runId,
        version: briefStatusAtStart.latest_version,
        note: initialAckNote,
      });
      ackedBriefVersion = briefStatusAtStart.latest_version;
    }

    const loopStartedAt = Date.now();
    const maxLoops = Math.max(1, spec.maxRounds);
    const workerModelTier: 'deep' | 'balanced' = ctx.gateway.isTierReady('deep')
      ? 'deep'
      : 'balanced';
    const workerContextWindow = resolveBoundContextWindow(ctx.gateway, 'creation', workerModelTier);
    const workerCompactionThresholds = resolveWorkerCompactionThresholds(workerContextWindow);
    const workerSystemTokens =
      estimateMessagesTokens([], promptCtx.effectiveSystemPrompt) +
      estimateSerializedToolsTokens(tools);
    const bufferedSteers: Array<ReturnType<typeof ctx.drainSteers>[number]> = [];
    const hasPendingSteers = (): boolean => {
      const drained = ctx.drainSteers();
      if (drained.length > 0) bufferedSteers.push(...drained);
      return bufferedSteers.length > 0;
    };
    let transientRoundRecoveries = 0;

    for (let round = 0; round < maxLoops; round += 1) {
      activeRound = round;
      if (Date.now() - loopStartedAt > spec.timeoutMs) {
        const timeoutSummary = `任务「${spec.title}」耗时超过预期，已先停在这里。`;
        recordWorkerStepRow(
          ctx,
          spec.runId,
          stepIndexRef.current++,
          '执行超时',
          'worker.loop_guard',
          false,
          undefined,
          timeoutSummary,
        );
        saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndexRef.current });
        return {
          status: 'failed',
          summary: timeoutSummary,
          artifacts: state.deliverables,
          acceptancePassed: false,
          errorCode: 'ERR_RUN_TIMEOUT',
          errorMessage: timeoutSummary,
        };
      }
      if (ctx.abortSignal.aborted) {
        recordCheckpointRow(
          ctx,
          spec.runId,
          stepIndexRef.current,
          JSON.stringify({ round }),
          'resume_react',
        );
        saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndexRef.current });
        return {
          status: 'cancelled',
          summary: '任务已按你的要求停下来。',
          artifacts: state.deliverables,
          acceptancePassed: false,
        };
      }

      // Project bounded earlier tool calls and drain live steering before the next round.
      const steers = [...bufferedSteers.splice(0), ...ctx.drainSteers()];
      const resetLoopCountersForUserGuidance = (): void => {
        state.writtenContentHashes.clear();
        resetWorkerLoopGuardState(guard);
      };
      if (steers.length > 0) resetLoopCountersForUserGuidance();
      const prefaces: string[] = [];
      if (pendingTranscript) {
        prefaces.push(
          role === 'verifier'
            ? promptCtx.wrapVerifierUntrusted(pendingTranscript, 'tool-transcript')
            : pendingTranscript,
        );
        pendingTranscript = '';
      }
      const pendingBriefStatus = getBriefRevisionStatus(ctx.db, spec.runId);
      if (pendingBriefStatus.latest_version > ackedBriefVersion) {
        const pendingRevision =
          pendingBriefStatus.latest_revision &&
          pendingBriefStatus.latest_revision.version === pendingBriefStatus.latest_version
            ? pendingBriefStatus.latest_revision
            : null;
        prefaces.push(
          pendingRevision
            ? formatBriefRevisionPrompt(pendingRevision)
            : `<brief_revision version="${pendingBriefStatus.latest_version}">
任务要求已更新到第 ${pendingBriefStatus.latest_version} 版，请以最新验收标准为准继续执行。
</brief_revision>`,
        );
        const ackNote = `brief v${pendingBriefStatus.latest_version} received; affects_current_step=true; rollback_required=false`;
        ackBriefRevision({
          db: ctx.db,
          runId: spec.runId,
          version: pendingBriefStatus.latest_version,
          note: ackNote,
        });
        ackedBriefVersion = pendingBriefStatus.latest_version;
        resetLoopCountersForUserGuidance();
        recordWorkerStepRow(
          ctx,
          spec.runId,
          stepIndexRef.current++,
          `已确认第 ${pendingBriefStatus.latest_version} 版要求`,
          'worker.brief',
          true,
          undefined,
          `已收到任务要求第 ${pendingBriefStatus.latest_version} 版，并纳入本轮执行上下文。`,
        );
      }
      if (steers.length > 0) {
        const steerText = steers.map((s) => `- ${s.instruction}`).join('\n');
        prefaces.push(
          `<mid_flight_steer>\n用户中途补充要求：\n${steerText}\n请立刻结合新要求调整接下来的执行并核验产出。\n</mid_flight_steer>`,
        );
        recordWorkerStepRow(
          ctx,
          spec.runId,
          stepIndexRef.current,
          `响应中途补充：${steers[0]!.instruction.slice(0, 32)}`,
          'worker.steer',
          true,
        );
        stepIndexRef.current += 1;
      }

      // Between rounds, fold completed steps into a rolling summary/evidence index.
      // When the provider returned full response messages, tool results stay in conversation
      // and no transcript/retrieval repo-map preface is needed (append-only prefix stays cached).
      buildContextCompaction(ctx.db, spec.runId);
      if (round > 0 && !carryToolMessages) {
        prefaces.push(
          ...buildUnpersistedRoundPrefaces({
            db: ctx.db,
            dataDir: ctx.dataDir,
            spec,
            role,
            workspaceDir,
            steers,
            injectedLibraryReadIds: promptCtx.injectedLibraryReadIds,
            repoMapState,
            wrapVerifierUntrusted: promptCtx.wrapVerifierUntrusted,
          }),
        );
      }
      const isStagnant = guard.duplicateStagnantRounds > 0 || guard.discoveryOnlyRounds >= 6;
      if (guard.emptyRounds > 0 && !isStagnant) {
        prefaces.push(buildEmptyRoundPreface(role));
      }
      if (isStagnant) {
        prefaces.push(
          buildRoundLoopBreakerPreface({
            role,
            appMode,
            carryToolMessages,
            stagnantCapabilities: guard.stagnantCapabilities,
          }),
        );
      }
      appendRoundPrefacesToMessages(messages, prefaces, sentMessageCount);

      const roundStartStepIndex = getMaxStepIndex(ctx.db, spec.runId);
      const workspaceVersionBefore = getWorkspaceVersion(ctx.db, spec.runId);
      const workspaceFingerprintBefore = computeWorkspaceFingerprint(workspaceDir);
      const deliverablesBefore = state.deliverables.length;
      const capabilityBlockedEventsBefore = state.capabilityBlockedEvents.length;
      guard.capabilityBlockBaseline = null;
      const donePlanIdsBefore = new Set(
        listRunPlanSteps(ctx.db, spec.runId)
          .filter((step) => step.status === 'done')
          .map((step) => step.id),
      );
      persistConversation();
      sentMessageCount = Math.max(sentMessageCount, messages.length);
      const workerSystemPrefixSha256 = createHash('sha256')
        .update(
          `${promptCtx.effectiveSystemPrompt}\0${Object.keys(tools).sort().join(',')}`,
          'utf8',
        )
        .digest('hex');
      const workerSandboxKey = !promptCtx.sandboxAvailable
        ? 'nosandbox'
        : promptCtx.buildNetworkAvailable
          ? ctx.sandboxExecutionMode === 'local_process'
            ? 'local'
            : 'build'
          : 'offline';
      const sharedWorkerCacheKey = `ailora:worker:${role}:${workerSandboxKey}:${appMode ? 'app' : 'gen'}${promptCtx.inboundEmailTainted ? ':email' : ''}${promptCtx.goalWorkspaceSection ? ':goal' : ''}:v1`;

      let gen: Awaited<ReturnType<typeof ctx.gateway.generateText>>;
      try {
        gen = await ctx.gateway.generateText({
          tier: workerModelTier,
          scenario: 'creation',
          plane: 'capabilities',
          layer: role === 'verifier' ? 'verifier' : 'worker',
          usageScope: role === 'verifier' ? 'verifier' : 'worker',
          traceId: spec.traceId,
          runId: spec.runId,
          cacheKey: sharedWorkerCacheKey,
          prefixSha256: workerSystemPrefixSha256,
          system: promptCtx.effectiveSystemPrompt,
          messages,
          tools,
          maxSteps: 12,
          // `finish` is terminal; human-interruption states (browser takeover, approval, checkpoint)
          // also halt the step loop immediately so the worker yields without wasting an extra turn.
          stopWhenToolNames: ['finish'],
          stopWhen: () =>
            Boolean(
              state.pendingBrowserTakeover ||
              state.pendingApproval ||
              state.pendingCheckpoint ||
              state.pendingPaymentReconfirm,
            ),
          abortSignal: ctx.abortSignal,
          ...(ctx.onStreamProgress ? { onStreamProgress: ctx.onStreamProgress } : {}),
        });
      } catch (rawGenErr) {
        ctx.onClearLiveActivity?.();
        const mergedPartialMessages = mergePartialResponseMessagesOnError({
          rawGenErr,
          db: ctx.db,
          spec,
          role,
          messages,
          workerSystemTokens,
          triggerTokens: workerCompactionThresholds.triggerTokens,
          targetTokens: workerCompactionThresholds.targetTokens,
        });
        if (mergedPartialMessages) {
          carryToolMessages = true;
          sentMessageCount = messages.length;
        }
        const delayMs = resolveTransientRoundRecoveryDelayMs({
          rawGenErr,
          db: ctx.db,
          runId: spec.runId,
          roundStartStepIndex,
          mergedPartialMessages,
          abortSignal: ctx.abortSignal,
          hasPendingHumanInterruption: Boolean(
            state.pendingApproval ||
            state.pendingCheckpoint ||
            state.pendingBrowserTakeover ||
            state.pendingPaymentReconfirm,
          ),
          finishAccepted: state.finishAccepted,
          transientRoundRecoveries,
          transientRecoveryBackoffMs: ctx.transientRecoveryBackoffMs,
        });
        if (delayMs === null) {
          throw rawGenErr;
        }
        transientRoundRecoveries += 1;
        await sleepForTransientRecovery(delayMs, ctx.abortSignal);
        round -= 1;
        continue;
      }

      if (hasCheckpointDecision && !checkpointInjectionMarked) {
        ctx.markCheckpointInjected?.([...promptCtx.checkpointDecisionIds]);
        checkpointInjectionMarked = true;
      }
      const carried = gen.responseMessages;
      if (Array.isArray(carried) && carried.length > 0) {
        carryToolMessages = true;
        for (const message of carried) {
          messages.push(message);
        }
        if (
          workerSystemTokens + estimateMessagesTokens(messages) >
          workerCompactionThresholds.triggerTokens
        ) {
          compactPersistentMessages(messages, buildResumeContextSection(ctx.db, spec.runId), {
            triggerTokens: workerCompactionThresholds.triggerTokens,
            targetTokens: workerCompactionThresholds.targetTokens,
            systemTokens: workerSystemTokens,
          });
        }
      } else if (gen.text.trim()) {
        messages.push({ role: 'assistant', content: gen.text });
      }
      sentMessageCount = messages.length;
      persistConversation();

      const interruptionResult = handlePendingWorkerInterruption({
        spec,
        ctx,
        state,
        round,
        stepIndex: stepIndexRef.current,
      });
      if (interruptionResult) return interruptionResult;

      if (!carryToolMessages) {
        const projection = buildToolTranscript(ctx.db, spec.runId, {
          afterStepIndex: lastProjectedStepIndex,
          maxEntries: 10,
          maxChars: 4_500,
        });
        if (projection.text) {
          pendingTranscript = projection.text;
        }
        lastProjectedStepIndex = Math.max(lastProjectedStepIndex, projection.maxStepIndex);
      }
      recordCheckpointRow(
        ctx,
        spec.runId,
        stepIndexRef.current,
        JSON.stringify({ round, finished: state.finishAccepted }),
        null,
      );
      saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndexRef.current });

      if (state.finishAccepted) {
        return complete(
          state.finishSummary ?? gen.text.trim() ?? `已完成「${spec.title}」。`,
          round,
          true,
        );
      }

      const progressOutcome = evaluateWorkerRoundProgress({
        db: ctx.db,
        runId: spec.runId,
        title: spec.title,
        round,
        appMode,
        roundStartStepIndex,
        workspaceVersionBefore,
        workspaceVersionAfter: getWorkspaceVersion(ctx.db, spec.runId),
        workspaceFingerprintBefore,
        workspaceFingerprintAfter: computeWorkspaceFingerprint(workspaceDir),
        deliverablesBefore,
        capabilityBlockedEventsBefore,
        donePlanIdsBefore,
        state,
        guard,
        carried,
        genText: gen.text,
        hasPendingSteers,
        hasPendingBriefRevision: () => getBriefRevisionStatus(ctx.db, spec.runId).pending,
      });
      if (progressOutcome.kind === 'break') {
        break;
      }
      if (progressOutcome.kind === 'fail') {
        if (progressOutcome.recordStepName) {
          recordWorkerStepRow(
            ctx,
            spec.runId,
            stepIndexRef.current++,
            progressOutcome.recordStepName,
            'worker.loop_guard',
            false,
            undefined,
            progressOutcome.summary,
          );
        }
        saveLoopState(ctx.db, spec.runId, { round, step_index: stepIndexRef.current });
        return {
          status: 'failed',
          summary: progressOutcome.summary,
          artifacts: state.deliverables,
          acceptancePassed: false,
          errorCode: progressOutcome.errorCode,
          errorMessage: progressOutcome.summary,
        };
      }
      if (progressOutcome.kind === 'complete') {
        return complete(progressOutcome.summary, round, progressOutcome.forceAcceptancePassed);
      }
    }

    if (guard.capabilityBlockedRounds > 0 && !state.finishAccepted) {
      const blockedSummary =
        guard.lastCapabilityBlockedDetail ||
        `「${spec.title}」所需的环境能力当前未启用，无法继续自动完成。`;
      recordWorkerStepRow(
        ctx,
        spec.runId,
        stepIndexRef.current++,
        '所需环境能力未启用',
        'worker.loop_guard',
        false,
        undefined,
        blockedSummary,
      );
      saveLoopState(ctx.db, spec.runId, { round: maxLoops - 1, step_index: stepIndexRef.current });
      return {
        status: 'failed',
        summary: blockedSummary,
        artifacts: state.deliverables,
        acceptancePassed: false,
        errorCode: 'ERR_WORKER_CAPABILITY_BLOCKED',
        errorMessage: blockedSummary,
      };
    }

    return complete(
      state.finishSummary ?? `已完成「${spec.title}」的阶段执行。`,
      maxLoops - 1,
      state.finishAccepted || state.deliverables.length > 0,
    );
  }
}
