import { createHash } from 'node:crypto';
import type { ModelMessage, ToolSet } from 'ai';
import {
  AiloraError,
  SOFT_DELEGATION_NUDGE_HEAVY_STEPS,
  TOOL_OUTPUT_SPILL_DEFAULT_BYTES,
  type LlmStreamActivityEvent,
  type SubagentTemplate,
} from '@ailora/protocol';
import {
  HEAVY_WORKSPACE_TOOL_NAMES,
  buildSoftDelegationNudge,
  compactPairedModelMessages,
  createTemporaryVisualObservationMessageBatch,
  estimateMaskingTokens,
  isTemporaryVisualObservationMessage,
  maskModelTrajectoryObservations,
  maskOldVisualObservations,
  spillOversizedToolOutput,
  type MaskableModelMessage,
  type TemporaryVisualObservationInput,
} from '../config/context-masking.js';
import {
  completeMissingToolResults,
  type ApiProtocol,
  type ModelGateway,
  type ModelScenario,
  type ModelTier,
} from '../llm/index.js';
import {
  DEFAULT_WORKER_CONTEXT_WINDOW,
  WORKER_COMPACTION_ASYNC_SOFT_RATIO,
  WORKER_COMPACTION_TARGET_RATIO,
  WORKER_COMPACTION_TRIGGER_RATIO,
  estimateMessagesTokens,
} from './context-compaction.js';

export interface AgentLoopInboxInjection {
  readonly id?: string | undefined;
  readonly kind: 'user_message' | 'subagent_message' | 'routine_event' | 'main_instruction';
  readonly senderLabel?: string | undefined;
  readonly text: string;
}

export interface AgentLoopStepInfo {
  readonly stepIndex: number;
  readonly toolNames: readonly string[];
  readonly text: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly inboxInjectedCount: number;
  readonly visualObservationsInjected: number;
  readonly softDelegationNudgeInjected: boolean;
  readonly stepResponseMessages: readonly ModelMessage[];
  /** Full working message trajectory at the end of this step (for live `fork` snapshots). */
  readonly messages?: readonly ModelMessage[] | undefined;
}

export type AgentLoopStepDecision = void | {
  readonly stop: true;
  readonly status: 'completed' | 'failed';
  readonly text?: string | undefined;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
};

export interface AgentLoopInput {
  readonly role: 'main' | 'subagent';
  readonly template?: SubagentTemplate | undefined;
  readonly traceId: string;
  readonly threadId: string;
  readonly runId?: string | undefined;
  readonly gateway: ModelGateway;
  readonly scenario?: ModelScenario | undefined;
  readonly tier?: Exclude<ModelTier, 'embedding'> | undefined;
  readonly systemPrompt: string;
  readonly systemBlocks?:
    readonly { readonly text: string; readonly cacheControl?: boolean | undefined }[] | undefined;
  readonly initialMessages: readonly ModelMessage[];
  readonly tools: ToolSet;
  readonly apiProtocol?: ApiProtocol | undefined;
  readonly contextWindow?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly spillDir?: string | undefined;
  readonly spillDisplayDirRel?: string | undefined;
  readonly spillMaxBytes?: number | undefined;
  readonly maxSteps?: number | undefined;
  readonly repeatCallLimit?: number | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  readonly originChannel?: string | undefined;
  readonly cacheKey?: string | undefined;
  readonly prefixSha256?: string | undefined;
  /** When true (default for `main`), streams text deltas via `gateway.streamText`. */
  readonly streaming?: boolean | undefined;
  readonly pollInbox?:
    | (() => Promise<readonly AgentLoopInboxInjection[]> | readonly AgentLoopInboxInjection[])
    | undefined;
  readonly consumePendingVisualObservations?:
    (() => readonly TemporaryVisualObservationInput[]) | undefined;
  readonly onTextDelta?: ((delta: string) => void) | undefined;
  readonly onStepComplete?:
    | ((info: AgentLoopStepInfo) => AgentLoopStepDecision | Promise<AgentLoopStepDecision>)
    | undefined;
  readonly onPersistConversation?:
    ((messages: readonly ModelMessage[], stepIndex: number) => void | Promise<void>) | undefined;
  readonly onAsyncSoftCompact?:
    | ((info: {
        readonly estimatedTokens: number;
        readonly contextWindow: number;
        readonly pressureRatio: number;
      }) => void | Promise<void>)
    | undefined;
  readonly onSoftDelegationNudge?: ((consecutiveHeavySteps: number) => void) | undefined;
  readonly shouldStopAfterTool?:
    ((toolName: string, input: unknown, output: unknown) => boolean) | undefined;
  readonly stopWhen?: (() => boolean) | undefined;
  readonly onStreamProgress?: ((event: LlmStreamActivityEvent) => void) | undefined;
  readonly compactionSummaryProvider?: (() => string) | undefined;
}

export interface AgentLoopResult {
  readonly status: 'completed' | 'aborted' | 'failed' | 'max_steps';
  readonly text: string;
  readonly messages: readonly ModelMessage[];
  readonly stepsCompleted: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly totalCostUsd: number;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly softDelegationNudgeCount: number;
  readonly inboxInjectedCount: number;
  readonly compactedCount: number;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
  readonly error?: unknown | undefined;
}

function extractStepToolCallSummaries(messages: readonly ModelMessage[]): {
  readonly toolNames: string[];
  readonly signatures: string[];
} {
  const toolNames: string[] = [];
  const signatures: string[] = [];
  for (const msg of messages) {
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const part of msg.content as readonly unknown[]) {
      if (!part || typeof part !== 'object') continue;
      const rec = part as Record<string, unknown>;
      if (rec['type'] === 'tool-call' && typeof rec['toolName'] === 'string') {
        toolNames.push(rec['toolName']);
        const rawInput = 'input' in rec ? rec['input'] : rec['args'];
        const sigHash = createHash('sha256')
          .update(`${rec['toolName']}:${JSON.stringify(rawInput ?? {})}`, 'utf8')
          .digest('hex')
          .slice(0, 16);
        signatures.push(`${rec['toolName']}#${sigHash}`);
      }
    }
  }
  return { toolNames, signatures };
}

function formatInboxInjectionsBlock(
  role: 'main' | 'subagent',
  items: readonly AgentLoopInboxInjection[],
): string {
  const tag = role === 'main' ? 'step_inbox_update' : 'main_instruction_update';
  const lines: string[] = [
    `<${tag} count="${items.length}" note="Arrived during your active turn. Incorporate seamlessly without discarding valid progress.">`,
  ];
  for (const item of items) {
    const label = item.senderLabel ? ` from="${item.senderLabel.replace(/["\r\n]/g, ' ')}"` : '';
    lines.push(`<inbox_item kind="${item.kind}"${label}>`, item.text.trim(), '</inbox_item>');
  }
  lines.push(`</${tag}>`);
  return lines.join('\n');
}

function appendUserMessageSafely(messages: ModelMessage[], text: string): void {
  const last = messages[messages.length - 1];
  // Never merge inbox updates or soft delegation nudges into a temporary visual observation
  // message: temporary visual blocks are auto-masked on the next step, so keeping non-visual
  // user injections in their own message guarantees they can never be stripped with old pixels.
  if (
    last &&
    last.role === 'user' &&
    !isTemporaryVisualObservationMessage(last as unknown as MaskableModelMessage)
  ) {
    if (typeof last.content === 'string') {
      messages[messages.length - 1] = {
        role: 'user',
        content: last.content ? `${last.content}\n\n${text}` : text,
      };
    } else if (Array.isArray(last.content)) {
      messages[messages.length - 1] = {
        role: 'user',
        content: [...last.content, { type: 'text', text }],
      };
    } else {
      messages.push({ role: 'user', content: text });
    }
    return;
  }
  messages.push({ role: 'user', content: text });
}

interface WrappedToolTracker {
  stopRequested: boolean;
}

function wrapToolsForAgentLoop(params: {
  readonly tools: ToolSet;
  readonly spillDir?: string | undefined;
  readonly spillDisplayDirRel?: string | undefined;
  readonly spillMaxBytes: number;
  readonly inboundEmail: boolean;
  readonly shouldStopAfterTool?:
    ((toolName: string, input: unknown, output: unknown) => boolean) | undefined;
  readonly tracker: WrappedToolTracker;
}): ToolSet {
  const wrapped: Record<string, unknown> = {};
  for (const [toolName, definition] of Object.entries(params.tools)) {
    const def = definition as unknown as {
      readonly execute?: (input: unknown, options?: unknown) => Promise<unknown> | unknown;
    };
    if (typeof def?.execute !== 'function') {
      wrapped[toolName] = definition;
      continue;
    }
    const originalExecute = def.execute.bind(definition);
    wrapped[toolName] = {
      ...(definition as Record<string, unknown>),
      execute: async (input: unknown, options?: unknown) => {
        // Fail-closed inbound_email taint guard on `present(kind='setup')`
        if (
          params.inboundEmail &&
          toolName === 'present' &&
          input &&
          typeof input === 'object' &&
          (input as Record<string, unknown>)['kind'] === 'setup'
        ) {
          return {
            ok: false,
            error_code: 'ERR_POLICY_DENIED',
            error: 'Inbound email turns cannot present interactive setup cards.',
          };
        }

        const rawOutput = await originalExecute(input, options);

        if (params.shouldStopAfterTool?.(toolName, input, rawOutput)) {
          params.tracker.stopRequested = true;
        }

        // Skip spill if output already carries native multimodal attachment or was already spilled
        if (!params.spillDir || rawOutput === null || rawOutput === undefined) {
          return rawOutput;
        }
        if (typeof rawOutput === 'object' && !Array.isArray(rawOutput)) {
          const obj = rawOutput as Record<string, unknown>;
          if (obj['_nativeAttachment'] || obj['spilled'] === true) {
            return rawOutput;
          }
          const serialized = JSON.stringify(rawOutput);
          if (Buffer.byteLength(serialized, 'utf8') > params.spillMaxBytes) {
            const spilled = spillOversizedToolOutput({
              toolName,
              rawText: serialized,
              spillDir: params.spillDir,
              displayDirRel: params.spillDisplayDirRel,
              maxBytes: params.spillMaxBytes,
            });
            return {
              ok: obj['ok'] !== false,
              spilled: true,
              spill_path: spilled.spillRelPath,
              total_bytes: spilled.totalBytes,
              total_lines: spilled.totalLines,
              preview: spilled.text,
            };
          }
          return rawOutput;
        }
        if (typeof rawOutput === 'string') {
          if (Buffer.byteLength(rawOutput, 'utf8') > params.spillMaxBytes) {
            const spilled = spillOversizedToolOutput({
              toolName,
              rawText: rawOutput,
              spillDir: params.spillDir,
              displayDirRel: params.spillDisplayDirRel,
              maxBytes: params.spillMaxBytes,
            });
            return spilled.text;
          }
        }
        return rawOutput;
      },
    };
  }
  return wrapped as ToolSet;
}

/**
 * ADR-0123 Unified Single `AgentLoop` Engine shared by `main` and all 4 built-in + custom
 * async subagent templates:
 * - Honors 100% user-selected model & `reasoning_effort` (zero silent downgrade).
 * - Handles `openai_chat` temporary same-turn `role: 'user'` visual observation injection +
 *   automatic next-turn pixel masking.
 * - Enforces deterministic 8-12 KiB tool-output auto-spill, paired zero-LLM observation masking,
 *   paired-safe 75% synchronous / 60% async soft compaction, and `main` 4-step soft delegation nudge.
 * - Drains `pollInbox()` at every step boundary without aborting in-flight turns (aborts ONLY
 *   on explicit `abortSignal`).
 * - Enforces repeat-call fuse, OOM/degenerate-stream fuses, and fail-closed `inbound_email` taint.
 */
export async function runUnifiedAgentLoop(input: AgentLoopInput): Promise<AgentLoopResult> {
  const scenario: ModelScenario =
    input.scenario ?? (input.role === 'main' ? 'dialogue' : 'creation');
  const tier: Exclude<ModelTier, 'embedding'> =
    input.tier ?? (input.role === 'main' ? 'balanced' : 'balanced');
  const maxSteps = Math.max(1, Math.min(100, input.maxSteps ?? (input.role === 'main' ? 24 : 30)));
  const repeatCallLimit = Math.max(2, input.repeatCallLimit ?? 4);
  const spillMaxBytes = input.spillMaxBytes ?? TOOL_OUTPUT_SPILL_DEFAULT_BYTES;
  const streaming = input.streaming ?? input.role === 'main';
  const inboundEmail = input.originChannel === 'inbound_email';

  const primaryMeta =
    typeof input.gateway.getPrimaryRouteMeta === 'function'
      ? input.gateway.getPrimaryRouteMeta(scenario, tier)
      : null;
  const contextWindow = Math.max(
    4_096,
    input.contextWindow ??
      primaryMeta?.route?.contextWindow ??
      primaryMeta?.inferred?.contextWindow ??
      DEFAULT_WORKER_CONTEXT_WINDOW,
  );
  const syncTriggerTokens = Math.floor(contextWindow * WORKER_COMPACTION_TRIGGER_RATIO);
  const syncTargetTokens = Math.floor(contextWindow * WORKER_COMPACTION_TARGET_RATIO);
  const asyncSoftTriggerTokens = Math.floor(contextWindow * WORKER_COMPACTION_ASYNC_SOFT_RATIO);
  const systemTokens = estimateMaskingTokens(input.systemPrompt);

  const tracker: WrappedToolTracker = { stopRequested: false };
  const wrappedTools = wrapToolsForAgentLoop({
    tools: input.tools,
    spillDir: input.spillDir,
    spillDisplayDirRel: input.spillDisplayDirRel,
    spillMaxBytes,
    inboundEmail,
    shouldStopAfterTool: input.shouldStopAfterTool,
    tracker,
  });

  let messages: ModelMessage[] = [...input.initialMessages];
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCostUsd = 0;
  let lastProvider: string | undefined;
  let lastModel: string | undefined;
  let lastText = '';
  let stepsCompleted = 0;
  let consecutiveHeavySteps = 0;
  let softDelegationNudgeCount = 0;
  let inboxInjectedCount = 0;
  let compactedCount = 0;
  let freshVisualMessageCount = 0;
  let consecutiveRepeatSig = '';
  let consecutiveRepeatCount = 0;

  for (let stepIndex = 0; stepIndex < maxSteps; stepIndex += 1) {
    if (input.abortSignal?.aborted) {
      return {
        status: 'aborted',
        text: lastText,
        messages,
        stepsCompleted,
        totalInputTokens,
        totalOutputTokens,
        totalCacheReadTokens,
        totalCostUsd,
        provider: lastProvider,
        model: lastModel,
        softDelegationNudgeCount,
        inboxInjectedCount,
        compactedCount,
        errorCode: 'ERR_CANCELLED',
        errorMessage: 'AgentLoop aborted explicitly.',
      };
    }

    // 1. Mask old temporary visual observations (keeping ONLY freshly queued visual message(s)
    //    from the immediately preceding step so all parallel images survive exactly 1 model step,
    //    then auto-mask!)
    messages = maskOldVisualObservations(messages as unknown as readonly MaskableModelMessage[], {
      keepTrailingCount: freshVisualMessageCount,
    }) as unknown as ModelMessage[];
    freshVisualMessageCount = 0;

    // 2. Paired-safe zero-LLM observation masking over older large tool outputs
    messages = maskModelTrajectoryObservations(
      messages as unknown as readonly MaskableModelMessage[],
      {
        keepRecentUnits: 6,
        maskTemporaryVisuals: false,
      },
    ) as unknown as ModelMessage[];

    // 3. 75% synchronous paired-safe compaction (low-water target 40%)
    const currentTokens = systemTokens + estimateMessagesTokens(messages);
    if (currentTokens >= syncTriggerTokens) {
      const compacted = compactPairedModelMessages(
        messages as unknown as readonly MaskableModelMessage[],
        {
          summaryText: input.compactionSummaryProvider?.() ?? '',
          maxTokens: syncTriggerTokens,
          targetTokens: syncTargetTokens,
          systemTokens,
        },
      );
      if (compacted.compacted) {
        messages = compacted.messages as unknown as ModelMessage[];
        compactedCount += 1;
      }
    }

    // 4. Invoke unified ModelGateway (streaming or generateText, 1 step per loop iteration)
    tracker.stopRequested = false;
    let stepText = '';
    let stepInputTokens = 0;
    let stepOutputTokens = 0;
    let stepCacheReadTokens = 0;
    let stepCostUsd = 0;
    let stepResponseMessages: ModelMessage[] = [];

    try {
      const req = {
        tier,
        scenario,
        plane: (input.role === 'main' ? 'interaction' : 'capabilities') as
          'interaction' | 'capabilities',
        layer: (input.role === 'main' ? 'main' : 'worker') as 'main' | 'worker',
        usageScope: (input.role === 'main' ? 'main_turn' : 'worker') as 'main_turn' | 'worker',
        traceId: input.traceId,
        ...(input.runId ? { runId: input.runId } : {}),
        system: input.systemPrompt,
        ...(input.systemBlocks && input.systemBlocks.length > 0
          ? { systemBlocks: input.systemBlocks }
          : {}),
        messages,
        tools: wrappedTools,
        maxSteps: 1,
        ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
        ...(input.cacheKey ? { cacheKey: input.cacheKey } : {}),
        ...(input.prefixSha256 ? { prefixSha256: input.prefixSha256 } : {}),
        ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
        ...(input.onStreamProgress ? { onStreamProgress: input.onStreamProgress } : {}),
      };

      if (streaming) {
        const handle = await input.gateway.streamText(req);
        for await (const delta of handle.textStream) {
          stepText += delta;
          input.onTextDelta?.(delta);
        }
        const finalized = await handle.finalize();
        stepText = finalized.text || stepText;
        stepInputTokens = finalized.inputTokens;
        stepOutputTokens = finalized.outputTokens;
        stepCacheReadTokens = finalized.cacheReadTokens;
        stepCostUsd = finalized.costUsd;
        lastProvider = finalized.provider;
        lastModel = finalized.model;
        stepResponseMessages = completeMissingToolResults(finalized.responseMessages ?? []);
      } else {
        const res = await input.gateway.generateText(req);
        stepText = res.text;
        if (stepText) input.onTextDelta?.(stepText);
        stepInputTokens = res.inputTokens;
        stepOutputTokens = res.outputTokens;
        stepCacheReadTokens = res.cacheReadTokens;
        stepCostUsd = res.costUsd;
        lastProvider = res.provider;
        lastModel = res.model;
        stepResponseMessages = completeMissingToolResults(res.responseMessages ?? []);
      }
    } catch (err) {
      if (input.abortSignal?.aborted) {
        return {
          status: 'aborted',
          text: lastText,
          messages,
          stepsCompleted,
          totalInputTokens,
          totalOutputTokens,
          totalCacheReadTokens,
          totalCostUsd,
          provider: lastProvider,
          model: lastModel,
          softDelegationNudgeCount,
          inboxInjectedCount,
          compactedCount,
          errorCode: 'ERR_CANCELLED',
          errorMessage: 'AgentLoop aborted during model step.',
        };
      }
      const errorCode = err instanceof AiloraError ? err.code : 'ERR_AGENT_LOOP';
      const errorMessage = err instanceof Error ? err.message : 'AgentLoop step failed';
      return {
        status: 'failed',
        text: lastText,
        messages,
        stepsCompleted,
        totalInputTokens,
        totalOutputTokens,
        totalCacheReadTokens,
        totalCostUsd,
        provider: lastProvider,
        model: lastModel,
        softDelegationNudgeCount,
        inboxInjectedCount,
        compactedCount,
        errorCode,
        errorMessage,
        error: err,
      };
    }

    stepsCompleted += 1;
    totalInputTokens += stepInputTokens;
    totalOutputTokens += stepOutputTokens;
    totalCacheReadTokens += stepCacheReadTokens;
    totalCostUsd += stepCostUsd;
    if (stepText.trim()) lastText = stepText;

    // Append responseMessages cleanly (or synthesize assistant text message when provider returned text only)
    if (stepResponseMessages.length > 0) {
      messages = [...messages, ...stepResponseMessages];
    } else if (stepText) {
      messages = [...messages, { role: 'assistant', content: stepText }];
    }

    const { toolNames, signatures } = extractStepToolCallSummaries(stepResponseMessages);
    const hadToolCalls = toolNames.length > 0;

    // 5. Cross-protocol `openai_chat` temporary visual observation injection
    //    Pack all parallel visual observations from this step into one temporary visual message
    //    and track exact `freshVisualMessageCount` so zero parallel images are dropped.
    const pendingVisuals = input.consumePendingVisualObservations?.() ?? [];
    if (pendingVisuals.length > 0) {
      messages.push(
        createTemporaryVisualObservationMessageBatch(pendingVisuals) as unknown as ModelMessage,
      );
      freshVisualMessageCount = 1;
    }

    // 6. Non-blocking soft delegation nudge on `main` at >= 4 consecutive heavy steps
    let softNudgeInjected = false;
    if (input.role === 'main') {
      const spawned = toolNames.includes('spawn_subagent');
      const usedHeavyTool = toolNames.some((name) => HEAVY_WORKSPACE_TOOL_NAMES.has(name));
      if (spawned || !hadToolCalls) {
        consecutiveHeavySteps = 0;
      } else if (usedHeavyTool) {
        consecutiveHeavySteps += 1;
        if (consecutiveHeavySteps === SOFT_DELEGATION_NUDGE_HEAVY_STEPS) {
          const nudge = buildSoftDelegationNudge(consecutiveHeavySteps);
          if (nudge) {
            appendUserMessageSafely(messages, nudge);
            softDelegationNudgeCount += 1;
            softNudgeInjected = true;
            input.onSoftDelegationNudge?.(consecutiveHeavySteps);
          }
        }
      }
    }

    // 7. Step-boundary `pollInbox()` injection (NEVER aborts in-flight progress!)
    let stepInboxCount = 0;
    if (input.pollInbox && !input.abortSignal?.aborted) {
      const newItems = await input.pollInbox();
      if (newItems.length > 0) {
        stepInboxCount = newItems.length;
        inboxInjectedCount += newItems.length;
        appendUserMessageSafely(messages, formatInboxInjectionsBlock(input.role, newItems));
      }
    }

    // 8. Persist conversation snapshot & emit step hook
    await input.onPersistConversation?.(messages, stepsCompleted);
    const stepDecision = await input.onStepComplete?.({
      stepIndex: stepsCompleted,
      toolNames,
      text: stepText,
      inputTokens: stepInputTokens,
      outputTokens: stepOutputTokens,
      costUsd: stepCostUsd,
      inboxInjectedCount: stepInboxCount,
      visualObservationsInjected: pendingVisuals.length,
      softDelegationNudgeInjected: softNudgeInjected,
      stepResponseMessages,
      messages,
    });
    if (stepDecision && stepDecision.stop === true) {
      return {
        status: stepDecision.status,
        text: stepDecision.text ?? lastText,
        messages,
        stepsCompleted,
        totalInputTokens,
        totalOutputTokens,
        totalCacheReadTokens,
        totalCostUsd,
        provider: lastProvider,
        model: lastModel,
        softDelegationNudgeCount,
        inboxInjectedCount,
        compactedCount,
        ...(stepDecision.errorCode ? { errorCode: stepDecision.errorCode } : {}),
        ...(stepDecision.errorMessage ? { errorMessage: stepDecision.errorMessage } : {}),
      };
    }

    // 9. Repeat-call fuse (stop identical stagnant tool-call loops cleanly)
    if (hadToolCalls && signatures.length > 0) {
      const stepSig = signatures.join('|');
      if (stepSig === consecutiveRepeatSig) {
        consecutiveRepeatCount += 1;
      } else {
        consecutiveRepeatSig = stepSig;
        consecutiveRepeatCount = 1;
      }
      if (consecutiveRepeatCount >= repeatCallLimit) {
        return {
          status: 'failed',
          text: lastText,
          messages,
          stepsCompleted,
          totalInputTokens,
          totalOutputTokens,
          totalCacheReadTokens,
          totalCostUsd,
          provider: lastProvider,
          model: lastModel,
          softDelegationNudgeCount,
          inboxInjectedCount,
          compactedCount,
          errorCode: 'ERR_FUSE_REPEAT_CALL',
          errorMessage: `Stopped after ${consecutiveRepeatCount} identical consecutive tool-call steps (${toolNames.join(', ')}).`,
        };
      }
    } else {
      consecutiveRepeatSig = '';
      consecutiveRepeatCount = 0;
    }

    // 10. Exit condition: explicit stop-after-tool (e.g. subagent called `send_message(kind='done')`),
    //     external stopWhen (approval/checkpoint/takeover suspension), OR pure text response with
    //     no pending visual observations or new inbox messages.
    const shouldContinue =
      !tracker.stopRequested &&
      !(input.stopWhen?.() === true) &&
      (hadToolCalls || pendingVisuals.length > 0 || stepInboxCount > 0);
    if (!shouldContinue) {
      const finalTokens = systemTokens + estimateMessagesTokens(messages);
      if (finalTokens >= asyncSoftTriggerTokens && input.onAsyncSoftCompact) {
        await input.onAsyncSoftCompact({
          estimatedTokens: finalTokens,
          contextWindow,
          pressureRatio: Math.round((finalTokens / contextWindow) * 10_000) / 10_000,
        });
      }
      return {
        status: 'completed',
        text: lastText,
        messages,
        stepsCompleted,
        totalInputTokens,
        totalOutputTokens,
        totalCacheReadTokens,
        totalCostUsd,
        provider: lastProvider,
        model: lastModel,
        softDelegationNudgeCount,
        inboxInjectedCount,
        compactedCount,
      };
    }
  }

  return {
    status: 'max_steps',
    text: lastText,
    messages,
    stepsCompleted,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    totalCostUsd,
    provider: lastProvider,
    model: lastModel,
    softDelegationNudgeCount,
    inboxInjectedCount,
    compactedCount,
    errorCode: 'ERR_MAX_ROUNDS',
    errorMessage: `AgentLoop reached maximum steps (${maxSteps}).`,
  };
}
