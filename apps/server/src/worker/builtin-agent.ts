import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tool, type ModelMessage } from 'ai';
import {
  AiloraError,
  SHARED_WORKSPACE_TOOL_OUTPUTS_REL,
  SendMessageInputSchema,
  USER_PAUSE_ABORT_REASON,
  isBuiltinSubagentTemplate,
  type BuiltinSubagentTemplate,
  type LlmStreamActivityEvent,
  type SubagentRole,
  type SubagentTemplate,
} from '@ailora/protocol';
import type { TemporaryVisualObservationInput } from '../config/context-masking.js';
import { resolveSafeDataPath } from '../config/workspace-fs.js';
import {
  ackBriefRevision,
  drainUndeliveredAgentMessages,
  formatBriefRevisionPrompt,
  getBriefRevisionStatus,
  insertAgentMessage,
  listRunPlanSteps,
  withImmediateTx,
} from '../db/index.js';
import { projectModelText, resolveApiProtocol, type ModelTier } from '../llm/index.js';
import type {
  WorkerAdapter,
  WorkerExecutionContext,
  WorkerRunResult,
  WorkerTaskSpec,
} from './adapter.js';
import { runUnifiedAgentLoop, type AgentLoopInboxInjection } from './agent-loop.js';
import { createBuiltinWorkerTools, type WorkerToolsSessionState } from './builtin-tools.js';
import {
  WORKER_COMPACTION_TARGET_RATIO,
  WORKER_COMPACTION_TRIGGER_RATIO,
  estimateTextTokens,
  resolveBoundContextWindow,
} from './context-compaction.js';
import { loadCustomSubagentTemplate } from './custom-agent-templates.js';
import { projectModelModalCapabilities } from './multimodal-read.js';
import {
  buildToolTranscript,
  getMaxStepIndex,
  getNextStepIndex,
  getWorkspaceVersion,
  saveLoopState,
  takeAcceptanceFeedback,
} from './run-state.js';
import { terminateActiveSandboxJobsForRun } from './sandbox-jobs.js';
import { discoverSkillCatalog } from './skill-catalog.js';
import { executeAvatarPackSkill } from './skills/avatar-pack.js';
import {
  hydrateExistingInteractiveAppWorkspace,
  looksLikeInteractiveAppIntent,
} from './skills/interactive-app.js';
import {
  compactPersistentMessages,
  initializeWorkerMessages,
  loadSubagentConversationV1,
  mergePartialResponseMessagesOnError,
  resolveTransientRoundRecoveryDelayMs,
  savePersistedWorkerConversation,
  saveSubagentConversationV1,
  sleepForTransientRecovery,
  type CompactPersistentMessagesOptions,
} from './worker-conversation.js';
import {
  completeWorkerRun,
  computeWorkspaceFingerprint,
  handlePendingWorkerInterruption,
  sanitizeWorkerSummary,
} from './worker-deliverables.js';
import {
  buildAcceptanceFeedbackLines,
  buildBuiltinWorkerSystemPrefix,
  buildInitialWorkerPromptContext,
  buildSubagentDynamicEnvBlock,
  buildSubagentSystemPrompt,
  formatExistingAppHtmlBlock,
  formatWorkerBrowserRuntimeSection,
} from './worker-prompts.js';
import {
  createWorkerLoopGuardState,
  createWorkerStepJournalCallbacks,
  evaluateWorkerRoundProgress,
  recordCheckpointRow,
  recordWorkerStepRow,
  resetWorkerLoopGuardState,
  type WorkerStepRecordContext,
} from './worker-step-journal.js';

export {
  buildBuiltinWorkerSystemPrefix,
  compactPersistentMessages,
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
 * ADR-0123 Built-in General Subagent Adapter (`worker_adapter = 'builtin'`):
 * Routes ALL subagent execution through the unified `runUnifiedAgentLoop` engine with
 * template-filtered tools (`research` 7/8, `worker` 22/23, `browser` 8, `email` 4, or custom
 * `workspace/agents/<slug>.md`), lean persona-free system templates, 100% user-selected model
 * & `reasoning_effort`, step-boundary inbox injection, and `worker_conversation_v1` persistence.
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
        keepJobsForUserResume =
          (result.status === 'interrupted' && Boolean(result.interruption)) ||
          this.isUserPauseInterruption(spec.runId, ctx);
        return result;
      } catch (error) {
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
      ctx.onSkillOutcome(parsed.slug, result.status === 'completed');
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
    if (role === 'verifier') {
      return {
        status: 'failed',
        summary: 'Verifier role is retired under ADR-0123.',
        artifacts: [],
        acceptancePassed: false,
        errorCode: 'ERR_CONFLICT',
        errorMessage: 'legacy_role_retired',
      };
    }

    // 1. Avatar pack domain skill
    if (spec.metadata?.['task_kind'] === 'avatar_pack') {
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

    // 2. Interactive App secondary-edit hydration + unified loop
    if (looksLikeInteractiveAppIntent(spec)) {
      const effectiveSpec = await hydrateExistingInteractiveAppWorkspace(spec, ctx);
      return this.executeGeneralReActLoop(effectiveSpec, ctx, { appMode: true });
    }

    // 3. General Autonomous Unified AgentLoop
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
    const lastProjectedStepIndex = getMaxStepIndex(ctx.db, spec.runId);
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

    const template: SubagentTemplate =
      typeof spec.metadata?.['template'] === 'string' && spec.metadata['template'].trim()
        ? (spec.metadata['template'].trim() as SubagentTemplate)
        : 'worker';
    const isInboundEmailOrigin =
      ctx.originChannel === 'inbound_email' ||
      spec.metadata?.['origin_channel'] === 'inbound_email';
    const sandboxAvailable = ctx.sandboxAvailable ?? Boolean(ctx.sandboxClient);

    let baseTemplate: BuiltinSubagentTemplate = 'worker';
    let customBodyMd: string | undefined;
    if (isBuiltinSubagentTemplate(template)) {
      baseTemplate = template;
    } else {
      const customLoaded = loadCustomSubagentTemplate(ctx.dataDir, template, {
        inboundEmail: isInboundEmailOrigin,
        sandboxAvailable,
      });
      if (customLoaded) {
        baseTemplate = customLoaded.baseTemplate;
        customBodyMd = customLoaded.bodyMd;
      }
    }
    const readOnly = baseTemplate === 'research' || spec.metadata?.['read_only'] === true;

    let subagentErrorSummary: string | null = null;
    let subagentQuestionSummary: string | null = null;
    let stateRef: WorkerToolsSessionState | null = null;

    const sendMessageTool = tool({
      description:
        'Report private progress, question, final done findings, or error back to main (never visible to the user directly).',
      inputSchema: SendMessageInputSchema,
      execute: async (input) => {
        if (input.to !== 'main') {
          return {
            ok: false,
            error_code: 'ERR_AUTH_FORBIDDEN',
            error:
              'Subagents can only send_message to "main" (peer-to-peer messaging is forbidden).',
          };
        }
        const pendingBrief = getBriefRevisionStatus(ctx.db, spec.runId);
        if (input.kind === 'done' && pendingBrief.latest_version > 1 && pendingBrief.pending) {
          return {
            ok: false,
            accepted: false,
            error: `任务要求已更新到第 ${pendingBrief.latest_version} 版，尚未确认。请先按最新要求核对产出，再汇报 done。`,
          };
        }
        const cleanContent = projectModelText(input.content, { stripXmlTags: true }).trim();
        const subagentName =
          typeof spec.metadata?.['subagent_name'] === 'string'
            ? spec.metadata['subagent_name']
            : spec.runId;
        try {
          insertAgentMessage(ctx.db, {
            threadId: spec.threadId,
            runId: spec.runId,
            fromRole: 'subagent',
            fromAgentId: subagentName,
            toRole: 'main',
            toAgentId: 'main',
            kind: input.kind,
            content: cleanContent || input.content,
            deliverables: input.deliverables,
          });
        } catch {
          // Minimal test fixtures without migration 0010 still record summary cleanly below.
        }
        if (input.kind === 'done') {
          if (stateRef) {
            stateRef.finishSummary = cleanContent || input.content;
            stateRef.finishAccepted = true;
          }
          recordWorkerStepRow(
            ctx,
            spec.runId,
            stepIndexRef.current++,
            '已向主代理汇报结果',
            'worker.send_message',
            true,
            undefined,
            (cleanContent || input.content).slice(0, 4_000),
          );
        } else if (input.kind === 'error') {
          subagentErrorSummary = cleanContent || input.content;
        } else if (input.kind === 'question') {
          subagentQuestionSummary = cleanContent || input.content;
        }
        return {
          ok: true,
          delivered: true,
          to: 'main',
          kind: input.kind,
        };
      },
    });

    const guard = createWorkerLoopGuardState();
    const captureCapabilityBlockBaseline = () => ({
      stepIndex: getMaxStepIndex(ctx.db, spec.runId),
      workspaceVersion: getWorkspaceVersion(ctx.db, spec.runId),
      workspaceFingerprint: computeWorkspaceFingerprint(workspaceDir),
      deliverablesCount: stateRef?.deliverables.length ?? 0,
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
        template,
        readOnly,
        onCapabilityBlocked: () => {
          guard.capabilityBlockBaseline = captureCapabilityBlockBaseline();
        },
        extraTools: {
          send_message: sendMessageTool,
        },
      },
    );
    stateRef = state;

    if (appMode) {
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
        // Best-effort outcome attribution.
      }
    }

    const hasBalanced = ctx.gateway.isTierReady('balanced');
    const hasDeep = ctx.gateway.isTierReady('deep');
    if (!hasBalanced && !hasDeep) {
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
    const resolvedTier: Exclude<ModelTier, 'embedding'> = hasBalanced ? 'balanced' : 'deep';

    const routeMeta =
      typeof ctx.gateway.getPrimaryRouteMeta === 'function'
        ? ctx.gateway.getPrimaryRouteMeta('creation', resolvedTier)
        : undefined;
    const apiProtocol = routeMeta?.route
      ? resolveApiProtocol(routeMeta.route.provider, routeMeta.route.apiProtocol)
      : (routeMeta?.inferred.protocol ?? 'openai_chat');
    const modelCapabilities = projectModelModalCapabilities(routeMeta?.inferred.capabilities);
    const workerContextWindow = resolveBoundContextWindow(ctx.gateway, 'creation', resolvedTier);

    const promptCtx = buildInitialWorkerPromptContext({
      spec,
      ctx,
      role,
      appMode,
      feedback,
      priorTranscript,
    });
    const hasCheckpointDecision = role === 'worker' && promptCtx.checkpointDecisionIds.length > 0;
    const enabledSkillSlugs = discoverSkillCatalog(ctx.dataDir, ctx.db)
      .map((entry) => entry.slug)
      .filter((slug) => !(appMode && slug === 'interactive-app'));

    // Lean persona-free subagent system template (`<= 1,200` tokens; zero SOUL/IDENTITY/USER/MEMORY).
    const systemPrompt = buildSubagentSystemPrompt({
      template,
      baseTemplate,
      customBodyMd,
      allowedToolNames: Object.keys(tools),
      sandboxAvailable,
      inboundEmailTainted: isInboundEmailOrigin,
    });

    const persistedV1 = loadSubagentConversationV1(ctx.db, spec.runId);
    let initialMessages: ModelMessage[];
    if (persistedV1 && persistedV1.messages.length > 0) {
      initialMessages = [...persistedV1.messages];
      const resumeSections: string[] = [];
      if (promptCtx.preloadedExistingHtml) {
        const serializedPersisted = JSON.stringify(initialMessages);
        if (!serializedPersisted.includes('<existing_app_html')) {
          resumeSections.push(
            formatExistingAppHtmlBlock(promptCtx.preloadedExistingHtml, promptCtx.existingHtmlRel),
          );
        }
      }
      if (feedback) {
        resumeSections.push(buildAcceptanceFeedbackLines(feedback, true).join('\n'));
      }
      if (promptCtx.approvalNoteLines.length > 0) {
        resumeSections.push(promptCtx.approvalNoteLines.join('\n'));
      }
      if (promptCtx.checkpointDecisionBlock.length > 0) {
        resumeSections.push(promptCtx.checkpointDecisionBlock.join('\n'));
      }
      if (resumeSections.length > 0) {
        if (initialMessages[initialMessages.length - 1]?.role === 'user') {
          initialMessages.push({ role: 'assistant', content: 'Understood.' });
        }
        initialMessages.push({ role: 'user', content: resumeSections.join('\n\n') });
      }
    } else {
      const initialized = initializeWorkerMessages({
        db: ctx.db,
        spec,
        role,
        lastProjectedStepIndex,
        introLines: [
          buildSubagentDynamicEnvBlock({
            template,
            baseTemplate,
            workspaceCwd: spec.workspaceSubdir,
            isolation: spec.metadata?.['isolation'] === 'git_worktree' ? 'git_worktree' : 'shared',
            sandboxMode: !sandboxAvailable
              ? 'unavailable'
              : ctx.sandboxExecutionMode === 'local_process'
                ? 'local_process'
                : 'docker_container',
            modelCapabilities,
            enabledSkills: enabledSkillSlugs,
            inboundEmailTainted: isInboundEmailOrigin,
          }),
          '',
          ...promptCtx.introLines,
        ],
        preloadedExistingHtml: promptCtx.preloadedExistingHtml,
        existingHtmlRel: promptCtx.existingHtmlRel,
        feedback,
        approvalNoteLines: promptCtx.approvalNoteLines,
        checkpointDecisionBlock: promptCtx.checkpointDecisionBlock,
      });
      initialMessages = [...initialized.messages];
    }

    const briefStatusAtStart = getBriefRevisionStatus(ctx.db, spec.runId);
    let ackedBriefVersion = briefStatusAtStart.acked_version;
    if (!persistedV1 && briefStatusAtStart.latest_version > ackedBriefVersion) {
      ackBriefRevision({
        db: ctx.db,
        runId: spec.runId,
        version: briefStatusAtStart.latest_version,
        note: `brief v${briefStatusAtStart.latest_version} received in fresh task context; affects_current_step=false; rollback_required=false`,
      });
      ackedBriefVersion = briefStatusAtStart.latest_version;
    }

    const prefixSha256 = createHash('sha256')
      .update(`${systemPrompt}\0${Object.keys(tools).sort().join(',')}`, 'utf8')
      .digest('hex');
    const cacheKey = `ailora:subagent:${template}:${sandboxAvailable ? 'sbx' : 'nosbx'}${isInboundEmailOrigin ? ':email' : ''}:v1`;
    const spillDir = join(workspaceDir, SHARED_WORKSPACE_TOOL_OUTPUTS_REL);
    const pendingVisualQueue: TemporaryVisualObservationInput[] = [];
    let checkpointInjectionMarked = false;
    const workerSystemTokens = estimateTextTokens(systemPrompt) + 12;
    const triggerTokens = Math.floor(workerContextWindow * WORKER_COMPACTION_TRIGGER_RATIO);
    const targetTokens = Math.floor(workerContextWindow * WORKER_COMPACTION_TARGET_RATIO);

    let workingMessages: ModelMessage[] = [...initialMessages];
    let remainingSteps = Math.max(1, spec.maxRounds);
    let totalStepsExecuted = 0;
    let transientRoundRecoveries = 0;
    let loopRes!: Awaited<ReturnType<typeof runUnifiedAgentLoop>>;

    // Snapshot per-step loop-guard baselines before each step runs.
    let stepStartStepIndex = getMaxStepIndex(ctx.db, spec.runId);
    let stepWorkspaceVersionBefore = getWorkspaceVersion(ctx.db, spec.runId);
    let stepWorkspaceFingerprintBefore = computeWorkspaceFingerprint(workspaceDir);
    let stepDeliverablesBefore = state.deliverables.length;
    let stepCapabilityBlockedEventsBefore = state.capabilityBlockedEvents.length;
    let stepDonePlanIdsBefore = new Set(
      listRunPlanSteps(ctx.db, spec.runId)
        .filter((s) => s.status === 'done')
        .map((s) => s.id),
    );
    const refreshStepBaselines = (): void => {
      stepStartStepIndex = getMaxStepIndex(ctx.db, spec.runId);
      stepWorkspaceVersionBefore = getWorkspaceVersion(ctx.db, spec.runId);
      stepWorkspaceFingerprintBefore = computeWorkspaceFingerprint(workspaceDir);
      stepDeliverablesBefore = state.deliverables.length;
      stepCapabilityBlockedEventsBefore = state.capabilityBlockedEvents.length;
      stepDonePlanIdsBefore = new Set(
        listRunPlanSteps(ctx.db, spec.runId)
          .filter((s) => s.status === 'done')
          .map((s) => s.id),
      );
      guard.capabilityBlockBaseline = null;
    };

    for (;;) {
      loopRes = await runUnifiedAgentLoop({
        role: 'subagent',
        template,
        traceId: spec.traceId,
        threadId: spec.threadId,
        runId: spec.runId,
        gateway: ctx.gateway,
        scenario: 'creation',
        tier: resolvedTier,
        systemPrompt,
        initialMessages: workingMessages,
        tools,
        apiProtocol,
        contextWindow: workerContextWindow,
        spillDir,
        maxSteps: Math.max(1, remainingSteps),
        repeatCallLimit: 6,
        abortSignal: ctx.abortSignal,
        originChannel: isInboundEmailOrigin ? 'inbound_email' : ctx.originChannel,
        cacheKey,
        prefixSha256,
        streaming: false,
        onStreamProgress: ctx.onStreamProgress,
        consumePendingVisualObservations: () =>
          pendingVisualQueue.splice(0, pendingVisualQueue.length),
        pollInbox: () => {
          const injections: AgentLoopInboxInjection[] = [];
          const pendingBrief = getBriefRevisionStatus(ctx.db, spec.runId);
          if (pendingBrief.latest_version > ackedBriefVersion) {
            const rev =
              pendingBrief.latest_revision &&
              pendingBrief.latest_revision.version === pendingBrief.latest_version
                ? pendingBrief.latest_revision
                : null;
            injections.push({
              kind: 'main_instruction',
              senderLabel: 'brief_revision',
              text: rev
                ? formatBriefRevisionPrompt(rev)
                : `任务要求已更新到第 ${pendingBrief.latest_version} 版，请按最新要求继续执行。`,
            });
            ackBriefRevision({
              db: ctx.db,
              runId: spec.runId,
              version: pendingBrief.latest_version,
              note: `brief v${pendingBrief.latest_version} received; affects_current_step=true; rollback_required=false`,
            });
            recordWorkerStepRow(
              ctx,
              spec.runId,
              stepIndexRef.current++,
              `已收到第 ${pendingBrief.latest_version} 版任务要求`,
              'worker.brief',
              true,
            );
            ackedBriefVersion = pendingBrief.latest_version;
          }
          const steers = ctx.drainSteers();
          if (steers.length > 0) {
            state.writtenContentHashes.clear();
          }
          for (const steer of steers) {
            injections.push({
              kind: 'main_instruction',
              senderLabel: 'user_steer',
              text: steer.instruction,
            });
            recordWorkerStepRow(
              ctx,
              spec.runId,
              stepIndexRef.current++,
              `收到补充指令：${steer.instruction.slice(0, 60)}`,
              'worker.steer',
              true,
              undefined,
              steer.instruction,
            );
          }
          try {
            const agentMsgs = drainUndeliveredAgentMessages(ctx.db, spec.runId, 'subagent');
            for (const msg of agentMsgs) {
              injections.push({
                id: msg.id,
                kind: 'main_instruction',
                senderLabel: 'main',
                text: msg.content,
              });
            }
          } catch {
            // Legacy fixtures without migration 0010.
          }
          if (injections.length > 0) {
            resetWorkerLoopGuardState(guard);
          }
          return injections;
        },
        onPersistConversation: (msgs, stepIndex) => {
          activeRound = totalStepsExecuted + stepIndex;
          workingMessages = [...msgs];
          if (hasCheckpointDecision && !checkpointInjectionMarked) {
            ctx.markCheckpointInjected?.([...promptCtx.checkpointDecisionIds]);
            checkpointInjectionMarked = true;
          }
          saveSubagentConversationV1(ctx.db, {
            runId: spec.runId,
            template,
            workspaceCwd: spec.workspaceSubdir,
            messages: msgs,
            stepIndex: activeRound,
          });
          recordCheckpointRow(
            ctx,
            spec.runId,
            stepIndexRef.current,
            JSON.stringify({ round: activeRound, finished: state.finishAccepted }),
            null,
          );
          saveLoopState(ctx.db, spec.runId, {
            round: activeRound,
            step_index: stepIndexRef.current,
          });
        },
        onStepComplete: (step) => {
          if (
            state.pendingApproval ||
            state.pendingCheckpoint ||
            state.pendingPaymentReconfirm ||
            state.pendingBrowserTakeover ||
            state.finishAccepted ||
            subagentErrorSummary !== null
          ) {
            refreshStepBaselines();
            return;
          }
          const roundIdx = totalStepsExecuted + step.stepIndex - 1;
          const outcome = evaluateWorkerRoundProgress({
            db: ctx.db,
            runId: spec.runId,
            title: spec.title,
            round: roundIdx,
            appMode,
            roundStartStepIndex: stepStartStepIndex,
            workspaceVersionBefore: stepWorkspaceVersionBefore,
            workspaceVersionAfter: getWorkspaceVersion(ctx.db, spec.runId),
            workspaceFingerprintBefore: stepWorkspaceFingerprintBefore,
            workspaceFingerprintAfter: computeWorkspaceFingerprint(workspaceDir),
            deliverablesBefore: stepDeliverablesBefore,
            capabilityBlockedEventsBefore: stepCapabilityBlockedEventsBefore,
            donePlanIdsBefore: stepDonePlanIdsBefore,
            state,
            guard,
            carried: step.stepResponseMessages,
            genText: step.text,
            hasPendingSteers: () => step.inboxInjectedCount > 0,
            hasPendingBriefRevision: () =>
              getBriefRevisionStatus(ctx.db, spec.runId).latest_version > ackedBriefVersion,
          });
          refreshStepBaselines();
          if (outcome.kind === 'fail') {
            if (outcome.recordStepName) {
              recordWorkerStepRow(
                ctx,
                spec.runId,
                stepIndexRef.current++,
                outcome.recordStepName,
                'worker.loop_guard',
                false,
                undefined,
                outcome.summary,
              );
            }
            return {
              stop: true,
              status: 'failed',
              errorCode: outcome.errorCode,
              errorMessage: outcome.summary,
              text: outcome.summary,
            };
          }
          if (outcome.kind === 'complete') {
            return {
              stop: true,
              status: 'completed',
              text: outcome.summary,
            };
          }
          if (outcome.kind === 'break') {
            return {
              stop: true,
              status: 'completed',
              text: step.text,
            };
          }
          return;
        },
        shouldStopAfterTool: (toolName, toolInput, toolOutput) => {
          if (
            state.pendingApproval ||
            state.pendingCheckpoint ||
            state.pendingPaymentReconfirm ||
            state.pendingBrowserTakeover
          ) {
            return true;
          }
          if (toolName !== 'send_message') return false;
          const inp = toolInput as { to?: unknown; kind?: unknown } | undefined;
          const out = toolOutput as { ok?: unknown } | undefined;
          return (
            out?.ok === true &&
            inp?.to === 'main' &&
            (inp.kind === 'done' || inp.kind === 'question' || inp.kind === 'error')
          );
        },
        stopWhen: () =>
          Boolean(
            state.pendingApproval ||
            state.pendingCheckpoint ||
            state.pendingPaymentReconfirm ||
            state.pendingBrowserTakeover,
          ),
      });

      totalStepsExecuted += loopRes.stepsCompleted;
      remainingSteps = Math.max(0, remainingSteps - loopRes.stepsCompleted);

      if (loopRes.status === 'failed' && loopRes.error instanceof AiloraError) {
        const rawGenErr = loopRes.error;
        ctx.onClearLiveActivity?.();
        if (rawGenErr.details?.['unrecoverable_step_activity'] === true) {
          throw rawGenErr;
        }
        const mergedPartialMessages = mergePartialResponseMessagesOnError({
          rawGenErr,
          db: ctx.db,
          spec,
          role,
          messages: workingMessages,
          workerSystemTokens,
          triggerTokens,
          targetTokens,
        });
        const delayMs = resolveTransientRoundRecoveryDelayMs({
          rawGenErr,
          db: ctx.db,
          runId: spec.runId,
          roundStartStepIndex: stepStartStepIndex,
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
        if (delayMs !== null) {
          transientRoundRecoveries += 1;
          await sleepForTransientRecovery(delayMs, ctx.abortSignal);
          if (remainingSteps <= 0) remainingSteps = 1;
          refreshStepBaselines();
          continue;
        }
        if (
          rawGenErr.code === 'ERR_LLM_TIMEOUT' ||
          rawGenErr.code === 'ERR_LLM_RATE_LIMIT' ||
          rawGenErr.code === 'ERR_LLM_DEGENERATE_STREAM'
        ) {
          throw rawGenErr;
        }
      }
      break;
    }

    const interruptionResult = handlePendingWorkerInterruption({
      spec,
      ctx,
      state,
      round: totalStepsExecuted,
      stepIndex: stepIndexRef.current,
    });
    if (interruptionResult) return interruptionResult;

    if (ctx.abortSignal.aborted || loopRes.status === 'aborted') {
      return {
        status: 'cancelled',
        summary: '任务已按你的要求停下来。',
        artifacts: state.deliverables,
        acceptancePassed: false,
      };
    }

    if (loopRes.status === 'max_steps' && guard.capabilityBlockedRounds > 0) {
      const blockedSummary =
        guard.lastCapabilityBlockedDetail ||
        `「${spec.title}」所需的环境能力当前未启用，无法继续自动完成。`;
      return {
        status: 'failed',
        summary: blockedSummary,
        artifacts: state.deliverables,
        acceptancePassed: false,
        errorCode: 'ERR_WORKER_CAPABILITY_BLOCKED',
        errorMessage: blockedSummary,
      };
    }

    if (subagentErrorSummary || loopRes.status === 'failed') {
      const errorMsg =
        subagentErrorSummary ?? loopRes.errorMessage ?? `任务「${spec.title}」执行失败。`;
      return {
        status: 'failed',
        summary: errorMsg,
        artifacts: state.deliverables,
        acceptancePassed: false,
        errorCode: loopRes.errorCode ?? 'ERR_SUBAGENT_EXECUTION',
        errorMessage: errorMsg,
      };
    }

    const finalSummary =
      state.finishSummary ??
      subagentQuestionSummary ??
      (loopRes.text.trim() || `已完成「${spec.title}」。`);

    return completeWorkerRun({
      spec,
      ctx,
      state,
      appMode,
      summaryRaw: finalSummary,
      round: totalStepsExecuted,
      forceAcceptancePassed: state.finishAccepted || loopRes.status === 'completed',
      stepIndexRef,
    });
  }
}
