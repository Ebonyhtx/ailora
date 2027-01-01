import { createHash } from 'node:crypto';
import type { ModelMessage, ToolSet } from 'ai';
import {
  AiloraError,
  IN_LOOP_INLINE_IMAGE_MAX_COUNT,
  IN_LOOP_INLINE_MEDIA_MAX_BYTES,
  MAIN_STEP_BUDGET_SEGMENT_DEFAULT,
  SOFT_DELEGATION_NUDGE_HEAVY_STEPS,
  STAGNATION_CONSECUTIVE_ERROR_STEPS,
  STAGNATION_PERIOD2_MIN_CYCLES,
  SUBAGENT_STEP_BUDGET_SEGMENT_DEFAULT,
  TOOL_OUTPUT_SPILL_DEFAULT_BYTES,
  type BuiltinSubagentTemplate,
  type LlmStreamActivityEvent,
  type SubagentStagnationKind,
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
  type TwoTierRouteLookupOptions,
} from '../llm/index.js';
import {
  DEFAULT_WORKER_CONTEXT_WINDOW,
  WORKER_COMPACTION_ASYNC_SOFT_RATIO,
  WORKER_COMPACTION_TARGET_RATIO,
  WORKER_COMPACTION_TRIGGER_RATIO,
  estimateMessagesTokens,
  measureInlineMediaFootprint,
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
  readonly subagentBaseTemplate?: BuiltinSubagentTemplate | undefined;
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
  /**
   * ADR-0124 WS1: When true, reaching `maxSteps` yields a resumable `step_checkpoint` result
   * (preserving full conversation via `onPersistConversation`) instead of `max_steps`/`ERR_MAX_ROUNDS`.
   */
  readonly softStepCheckpoint?: boolean | undefined;
  readonly repeatCallLimit?: number | undefined;
  readonly period2MinCycles?: number | undefined;
  readonly consecutiveErrorStepsLimit?: number | undefined;
  readonly inlineMediaMaxBytes?: number | undefined;
  readonly inlineImageMaxCount?: number | undefined;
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

export interface AgentLoopStepCheckpointInfo {
  readonly pausedReason: 'step_checkpoint';
  readonly stepsInSegment: number;
  readonly stepBudgetSegment: number;
  readonly recentTools: readonly string[];
}

export interface AgentLoopResult {
  readonly status: 'completed' | 'aborted' | 'failed' | 'max_steps' | 'step_checkpoint';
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
  readonly stage1MaskCompactions?: number | undefined;
  readonly stage2PairedCompactions?: number | undefined;
  readonly stagnationKind?: SubagentStagnationKind | undefined;
  readonly stagnationSummary?: string | undefined;
  readonly stepCheckpoint?: AgentLoopStepCheckpointInfo | undefined;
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

interface StepErrorInspection {
  readonly totalResults: number;
  readonly failedResults: number;
  readonly errorSamples: readonly string[];
}

function inspectStructuredToolOutputError(toolName: string, rawOutput: unknown): string | null {
  if (!rawOutput || typeof rawOutput !== 'object' || Array.isArray(rawOutput)) return null;
  const rec = rawOutput as Record<string, unknown>;
  if (rec['type'] === 'error-text' || rec['type'] === 'error-json') {
    const val = rec['value'];
    const detail = typeof val === 'string' ? val : JSON.stringify(val ?? '');
    return `${toolName}: ${detail.slice(0, 140)}`;
  }
  if (rec['type'] === 'json' && rec['value'] && typeof rec['value'] === 'object') {
    return inspectStructuredToolOutputError(toolName, rec['value']);
  }
  if (rec['type'] === 'text' && typeof rec['value'] === 'string') {
    const trimmed = rec['value'].trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        return inspectStructuredToolOutputError(toolName, JSON.parse(trimmed));
      } catch {
        return null;
      }
    }
    return null;
  }
  if (rec['ok'] === false) {
    const code = typeof rec['error_code'] === 'string' ? rec['error_code'] : '';
    const msg = typeof rec['error'] === 'string' ? rec['error'] : '';
    const summary = [code, msg].filter(Boolean).join(' ').trim() || 'ok=false';
    return `${toolName}: ${summary.slice(0, 140)}`;
  }
  return null;
}

function inspectStepToolResultErrors(messages: readonly ModelMessage[]): StepErrorInspection {
  let totalResults = 0;
  let failedResults = 0;
  const errorSamples: string[] = [];
  for (const msg of messages) {
    if (msg.role !== 'tool' || !Array.isArray(msg.content)) continue;
    for (const part of msg.content as readonly unknown[]) {
      if (!part || typeof part !== 'object') continue;
      const rec = part as Record<string, unknown>;
      if (rec['type'] !== 'tool-result') continue;
      totalResults += 1;
      const toolName = typeof rec['toolName'] === 'string' ? rec['toolName'] : 'tool';
      const outputVal = 'output' in rec ? rec['output'] : rec['result'];
      if (rec['isError'] === true) {
        failedResults += 1;
        const sample =
          inspectStructuredToolOutputError(toolName, outputVal) ??
          `${toolName}: ${String(typeof outputVal === 'string' ? outputVal : JSON.stringify(outputVal ?? 'error')).slice(0, 140)}`;
        errorSamples.push(sample);
        continue;
      }
      const structuredError = inspectStructuredToolOutputError(toolName, outputVal);
      if (structuredError) {
        failedResults += 1;
        errorSamples.push(structuredError);
      }
    }
  }
  return { totalResults, failedResults, errorSamples };
}

interface WrappedToolTracker {
  stopRequested: boolean;
  stepToolCalls: number;
  stepToolErrors: number;
  stepErrorSamples: string[];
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

        params.tracker.stepToolCalls += 1;
        let rawOutput: unknown;
        try {
          rawOutput = await originalExecute(input, options);
        } catch (err) {
          params.tracker.stepToolErrors += 1;
          const errMsg = err instanceof Error ? err.message : String(err);
          params.tracker.stepErrorSamples.push(`${toolName}: ${errMsg.slice(0, 140)}`);
          throw err;
        }
        const structuredErr = inspectStructuredToolOutputError(toolName, rawOutput);
        if (structuredErr) {
          params.tracker.stepToolErrors += 1;
          params.tracker.stepErrorSamples.push(structuredErr);
        }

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
 * ADR-0123 / ADR-0124 Unified Single `AgentLoop` Engine shared by `main` and all 4 built-in +
 * custom async subagent templates:
 * - Honors 100% user-selected model & `reasoning_effort` (zero silent downgrade, zero
 *   hidden `maxOutputTokens` soft caps, ZERO tool-name/keyword loop interceptors).
 * - Strict Append-Only in-loop prefix cache below `syncTriggerTokens` (75%) and inline media
 *   ceilings (`IN_LOOP_INLINE_MEDIA_MAX_BYTES = 16 MiB`, `IN_LOOP_INLINE_IMAGE_MAX_COUNT = 32`);
 *   two-stage threshold batch compaction (Stage 1 soft observation/visual masking -> Stage 2
 *   paired-safe `compactPairedModelMessages`) returning immediately to Append-Only afterward.
 * - Handles `openai_chat` temporary same-turn `role: 'user'` visual observation injection while
 *   keeping cross-turn masking and deterministic 8-12 KiB tool-output auto-spill intact.
 * - Drains `pollInbox()` at every step boundary without aborting in-flight turns (aborts ONLY
 *   on explicit `abortSignal`).
 * - Enforces generalized tool-agnostic stagnation detection (`repeat_call`, `period2_cycle`,
 *   `consecutive_errors`), soft `step_checkpoint` yielding, and fail-closed `inbound_email` taint.
 */
export async function runUnifiedAgentLoop(input: AgentLoopInput): Promise<AgentLoopResult> {
  const scenario: ModelScenario =
    input.scenario ?? (input.role === 'main' ? 'dialogue' : 'creation');
  const tier: Exclude<ModelTier, 'embedding'> =
    input.tier ?? (input.role === 'main' ? 'balanced' : 'balanced');
  const defaultMaxSteps =
    input.role === 'main' ? MAIN_STEP_BUDGET_SEGMENT_DEFAULT : SUBAGENT_STEP_BUDGET_SEGMENT_DEFAULT;
  const maxSteps = Math.max(1, Math.min(100, input.maxSteps ?? defaultMaxSteps));
  const repeatCallLimit = Math.max(2, input.repeatCallLimit ?? 4);
  const period2MinCycles = Math.max(2, input.period2MinCycles ?? STAGNATION_PERIOD2_MIN_CYCLES);
  const consecutiveErrorStepsLimit = Math.max(
    2,
    input.consecutiveErrorStepsLimit ?? STAGNATION_CONSECUTIVE_ERROR_STEPS,
  );
  const inlineMediaMaxBytes = Math.max(
    1_024,
    input.inlineMediaMaxBytes ?? IN_LOOP_INLINE_MEDIA_MAX_BYTES,
  );
  const inlineImageMaxCount = Math.max(
    1,
    input.inlineImageMaxCount ?? IN_LOOP_INLINE_IMAGE_MAX_COUNT,
  );
  const spillMaxBytes = input.spillMaxBytes ?? TOOL_OUTPUT_SPILL_DEFAULT_BYTES;
  const streaming = input.streaming ?? input.role === 'main';
  const inboundEmail = input.originChannel === 'inbound_email';

  const twoTierOptions: TwoTierRouteLookupOptions | undefined =
    input.role === 'subagent' &&
    (input.template !== undefined || input.subagentBaseTemplate !== undefined)
      ? {
          ...(input.template !== undefined ? { subagentTemplate: input.template } : {}),
          ...(input.subagentBaseTemplate !== undefined
            ? { subagentBaseTemplate: input.subagentBaseTemplate }
            : {}),
        }
      : undefined;

  const primaryMeta =
    typeof input.gateway.getPrimaryRouteMeta === 'function'
      ? twoTierOptions
        ? input.gateway.getPrimaryRouteMeta(scenario, tier, twoTierOptions)
        : input.gateway.getPrimaryRouteMeta(scenario, tier)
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

  const tracker: WrappedToolTracker = {
    stopRequested: false,
    stepToolCalls: 0,
    stepToolErrors: 0,
    stepErrorSamples: [],
  };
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
  let stage1MaskCompactions = 0;
  let stage2PairedCompactions = 0;
  let freshVisualMessageCount = 0;
  let consecutiveRepeatSig = '';
  let consecutiveRepeatCount = 0;
  const recentStepSignatures: string[] = [];
  const recentStepToolLabels: string[] = [];
  let consecutiveErrorSteps = 0;
  const recentErrorSamples: string[] = [];
  const recentToolsExecuted: string[] = [];

  const isOverCompactionThreshold = (
    msgs: readonly ModelMessage[],
  ): {
    readonly over: boolean;
    readonly tokens: number;
    readonly mediaBytes: number;
    readonly imageCount: number;
  } => {
    const tokens = systemTokens + estimateMessagesTokens(msgs);
    const media = measureInlineMediaFootprint(msgs);
    const over =
      tokens >= syncTriggerTokens ||
      media.totalBinaryBytes > inlineMediaMaxBytes ||
      media.imageCount > inlineImageMaxCount;
    return {
      over,
      tokens,
      mediaBytes: media.totalBinaryBytes,
      imageCount: media.imageCount,
    };
  };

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
        stage1MaskCompactions,
        stage2PairedCompactions,
        errorCode: 'ERR_CANCELLED',
        errorMessage: 'AgentLoop aborted explicitly.',
      };
    }

    // ADR-0124 WS1: Strict Append-Only prefix cache below compaction & inline media thresholds.
    // NEVER mutate earlier tool_results or strip historical visuals unconditionally on each step.
    // ONLY when tokens >= syncTriggerTokens (75%) OR inline binary bytes > 16 MiB OR inline
    // images > 32, execute two-stage batch compaction and immediately resume Append-Only afterward.
    const preStepCheck = isOverCompactionThreshold(messages);
    if (preStepCheck.over) {
      const keepLatestVisuals = freshVisualMessageCount > 0 ? freshVisualMessageCount : 0;
      const latestStepUnits = keepLatestVisuals > 0 ? 2 : 1;

      // Stage 1: Batch soft masking of oldest visual & large tool observations (preserving latest step visuals)
      const afterVisualMask = maskOldVisualObservations(
        messages as unknown as readonly MaskableModelMessage[],
        { keepTrailingCount: keepLatestVisuals },
      ) as unknown as ModelMessage[];

      let stage1Messages = maskModelTrajectoryObservations(
        afterVisualMask as unknown as readonly MaskableModelMessage[],
        {
          keepRecentUnits: Math.max(4, latestStepUnits),
          maskTemporaryVisuals: false,
        },
      ) as unknown as ModelMessage[];

      let afterStage1 = isOverCompactionThreshold(stage1Messages);
      if (afterStage1.over) {
        stage1Messages = maskModelTrajectoryObservations(
          stage1Messages as unknown as readonly MaskableModelMessage[],
          {
            keepRecentUnits: latestStepUnits,
            maskTemporaryVisuals: false,
          },
        ) as unknown as ModelMessage[];
        afterStage1 = isOverCompactionThreshold(stage1Messages);
      }

      // ADR-0124 WS1 (Major #4): If a single step's trailing temporary visual batch or
      // native multimodal tool-result itself exceeds the 16 MiB / 32-image hard inline
      // ceiling, mask trailing binary payloads too before Stage 2 so oversized media is
      // never forwarded raw to the provider on any protocol.
      if (
        afterStage1.over &&
        (afterStage1.mediaBytes > inlineMediaMaxBytes ||
          afterStage1.imageCount > inlineImageMaxCount)
      ) {
        if (keepLatestVisuals > 0) {
          stage1Messages = maskOldVisualObservations(
            stage1Messages as unknown as readonly MaskableModelMessage[],
            { keepTrailingCount: 0 },
          ) as unknown as ModelMessage[];
          afterStage1 = isOverCompactionThreshold(stage1Messages);
        }
        if (
          afterStage1.over &&
          (afterStage1.mediaBytes > inlineMediaMaxBytes ||
            afterStage1.imageCount > inlineImageMaxCount)
        ) {
          stage1Messages = maskModelTrajectoryObservations(
            stage1Messages as unknown as readonly MaskableModelMessage[],
            {
              keepRecentUnits: 0,
              maskTemporaryVisuals: false,
              binaryOnly: true,
            },
          ) as unknown as ModelMessage[];
          afterStage1 = isOverCompactionThreshold(stage1Messages);
        }
      }

      if (
        stage1Messages.length !== messages.length ||
        stage1Messages.some((m, i) => m !== messages[i])
      ) {
        messages = stage1Messages;
        stage1MaskCompactions += 1;
      }

      // Stage 2: Paired-safe compaction if STILL over token or inline media ceiling
      if (afterStage1.over) {
        const mediaDrivenOverflow =
          afterStage1.tokens < syncTriggerTokens &&
          (afterStage1.mediaBytes > inlineMediaMaxBytes ||
            afterStage1.imageCount > inlineImageMaxCount);
        const effectiveMaxTokens = mediaDrivenOverflow
          ? Math.max(0, afterStage1.tokens - 1)
          : syncTriggerTokens;
        const effectiveTargetTokens = mediaDrivenOverflow
          ? Math.min(syncTargetTokens, Math.floor(afterStage1.tokens * 0.5))
          : syncTargetTokens;
        const compacted = compactPairedModelMessages(
          messages as unknown as readonly MaskableModelMessage[],
          {
            summaryText: input.compactionSummaryProvider?.() ?? '',
            maxTokens: effectiveMaxTokens,
            targetTokens: effectiveTargetTokens,
            systemTokens,
          },
        );
        const compactedChanged =
          compacted.messages.length !== messages.length ||
          compacted.messages.some((m, i) => m !== messages[i]);
        if (compacted.compacted) {
          messages = compacted.messages as unknown as ModelMessage[];
          compactedCount += 1;
          stage2PairedCompactions += 1;
        } else if (compactedChanged) {
          messages = compacted.messages as unknown as ModelMessage[];
          stage1MaskCompactions += 1;
        }
      }
    }
    freshVisualMessageCount = 0;

    // 4. Invoke unified ModelGateway (streaming or generateText, 1 step per loop iteration)
    tracker.stopRequested = false;
    tracker.stepToolCalls = 0;
    tracker.stepToolErrors = 0;
    tracker.stepErrorSamples = [];
    let stepText = '';
    let stepInputTokens = 0;
    let stepOutputTokens = 0;
    let stepCacheReadTokens = 0;
    let stepCostUsd = 0;
    let stepResponseMessages: ModelMessage[] = [];

    try {
      // ADR-0124 WS3: Forward `subagentTemplate` / `subagentBaseTemplate` into `ModelGateway`
      // so 2-tier routing honors Main, unified subagent override, or per-template override
      // with zero hidden `maxOutputTokens` cap and zero silent downgrade.
      const req = {
        tier,
        scenario,
        ...(twoTierOptions ?? {}),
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
    if (hadToolCalls) {
      for (const name of toolNames) {
        recentToolsExecuted.push(name);
      }
      if (recentToolsExecuted.length > 16) {
        recentToolsExecuted.splice(0, recentToolsExecuted.length - 16);
      }
    }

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

    // 9. Generalized, tool-agnostic stagnation detection (ZERO tool-name/keyword interceptors):
    //    (a) identical consecutive steps (`A -> A -> A -> A`, `repeat_call`),
    //    (b) period-2 alternating cycles (`A -> B -> A -> B`, `period2_cycle`),
    //    (c) consecutive all-error tool steps (`STAGNATION_CONSECUTIVE_ERROR_STEPS = 4`, `consecutive_errors`).
    if (stepInboxCount > 0) {
      // Fresh external user/main instructions reset prior stagnation counters cleanly.
      consecutiveRepeatSig = '';
      consecutiveRepeatCount = 0;
      recentStepSignatures.length = 0;
      recentStepToolLabels.length = 0;
      consecutiveErrorSteps = 0;
      recentErrorSamples.length = 0;
    } else if (hadToolCalls && signatures.length > 0) {
      const stepSig = signatures.join('|');
      const stepLabel = toolNames.join('+');

      // (a) Identical consecutive calls
      if (stepSig === consecutiveRepeatSig) {
        consecutiveRepeatCount += 1;
      } else {
        consecutiveRepeatSig = stepSig;
        consecutiveRepeatCount = 1;
      }
      if (consecutiveRepeatCount >= repeatCallLimit) {
        const stagnationSummary = `Stopped after ${consecutiveRepeatCount} identical consecutive tool-call steps (${toolNames.join(', ')}).`;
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
          stage1MaskCompactions,
          stage2PairedCompactions,
          stagnationKind: 'repeat_call',
          stagnationSummary,
          errorCode: 'ERR_FUSE_REPEAT_CALL',
          errorMessage: stagnationSummary,
        };
      }

      // (b) Period-2 alternating cycle (`A -> B -> A -> B`)
      recentStepSignatures.push(stepSig);
      recentStepToolLabels.push(stepLabel);
      const period2Window = period2MinCycles * 2;
      if (recentStepSignatures.length > period2Window) {
        recentStepSignatures.shift();
        recentStepToolLabels.shift();
      }
      if (recentStepSignatures.length === period2Window) {
        const sigA = recentStepSignatures[0]!;
        const sigB = recentStepSignatures[1]!;
        if (
          sigA !== sigB &&
          recentStepSignatures.every((sig, idx) => sig === (idx % 2 === 0 ? sigA : sigB))
        ) {
          const cycleLabel = `${recentStepToolLabels[0]} <-> ${recentStepToolLabels[1]}`;
          const stagnationSummary = `Stopped after ${period2MinCycles} alternating tool-call cycles (${cycleLabel}).`;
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
            stage1MaskCompactions,
            stage2PairedCompactions,
            stagnationKind: 'period2_cycle',
            stagnationSummary,
            errorCode: 'ERR_FUSE_REPEAT_CALL',
            errorMessage: stagnationSummary,
          };
        }
      }

      // (c) Consecutive all-error tool steps
      const resultInspection = inspectStepToolResultErrors(stepResponseMessages);
      const totalToolExecs =
        resultInspection.totalResults > 0 ? resultInspection.totalResults : tracker.stepToolCalls;
      const failedToolExecs =
        resultInspection.totalResults > 0
          ? Math.max(resultInspection.failedResults, tracker.stepToolErrors)
          : tracker.stepToolErrors;
      const stepAllFailed = totalToolExecs > 0 && failedToolExecs >= totalToolExecs;
      if (stepAllFailed) {
        consecutiveErrorSteps += 1;
        const sample =
          resultInspection.errorSamples[0] ??
          tracker.stepErrorSamples[0] ??
          `${stepLabel}: tool error`;
        recentErrorSamples.push(sample);
        if (recentErrorSamples.length > consecutiveErrorStepsLimit) {
          recentErrorSamples.shift();
        }
        if (consecutiveErrorSteps >= consecutiveErrorStepsLimit) {
          const stagnationSummary = `Stopped after ${consecutiveErrorSteps} consecutive all-error tool steps (${recentErrorSamples.join('; ')}).`;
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
            stage1MaskCompactions,
            stage2PairedCompactions,
            stagnationKind: 'consecutive_errors',
            stagnationSummary,
            errorCode: 'ERR_FUSE_REPEAT_CALL',
            errorMessage: stagnationSummary,
          };
        }
      } else {
        consecutiveErrorSteps = 0;
        recentErrorSamples.length = 0;
      }
    } else {
      consecutiveRepeatSig = '';
      consecutiveRepeatCount = 0;
      recentStepSignatures.length = 0;
      recentStepToolLabels.length = 0;
      consecutiveErrorSteps = 0;
      recentErrorSamples.length = 0;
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
        stage1MaskCompactions,
        stage2PairedCompactions,
      };
    }
  }

  if (input.softStepCheckpoint === true) {
    return {
      status: 'step_checkpoint',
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
      stage1MaskCompactions,
      stage2PairedCompactions,
      stepCheckpoint: {
        pausedReason: 'step_checkpoint',
        stepsInSegment: stepsCompleted,
        stepBudgetSegment: maxSteps,
        recentTools: recentToolsExecuted.slice(-8),
      },
    };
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
    stage1MaskCompactions,
    stage2PairedCompactions,
    errorCode: 'ERR_MAX_ROUNDS',
    errorMessage: `AgentLoop reached maximum steps (${maxSteps}).`,
  };
}
