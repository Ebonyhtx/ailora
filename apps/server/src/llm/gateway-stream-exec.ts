import type { DatabaseSync } from 'node:sqlite';
import {
  Output,
  generateText,
  streamText,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolSet,
} from 'ai';
import { AiloraError } from '@ailora/protocol';
import {
  buildProviderOptionsForRoute,
  classifyErrorDetails,
  createDegenerateStreamDetector,
  estimateCostUsd,
  resolveApiProtocol,
  type CreateLanguageModelRuntimeOptions,
  type ModelRouteCandidate,
} from './catalog.js';
import { buildStepExecutionControls } from './gateway-budgets.js';
import {
  recordFetchTelemetryEvent,
  recordStepUsages,
  type GatewayCacheTracker,
} from './gateway-cache-telemetry.js';
import {
  applyProviderCacheHints,
  canonicalizeToolsForCache,
  deriveUsageScope,
  extractStepToolNames,
  isRunawayStreamBreaker,
  normalizeUsage,
  resolveLayerFromRequest,
  sleepWithAbort,
  type GenerateChatRequest,
  type GenerateChatResponse,
  type ModelLayer,
  type StreamChatHandle,
  type UsageRowEntry,
  type UsageScope,
} from './gateway-helpers.js';
import {
  PERSISTABLE_UNFIT_FIELDS,
  hasFailedCandidateSignature,
  type GatewayRoutingState,
} from './gateway-routing.js';
import type { ResolvedModelBinding } from './model-binding.js';
import {
  TransportTextProjector,
  createModelTextProjector,
  projectModelText,
  projectTransportText,
  requestMentionsReplacementChar,
} from './projection.js';
import { repairRejectedReasoningHistory } from './reasoning-replay.js';
import { extractThinkBlocks } from './thinking-bridge.js';

const STREAM_PROGRESS_THROTTLE_MS = 300;

function isUserConfiguredReasoning(binding: ResolvedModelBinding): boolean {
  return (
    binding.reasoningSource === 'scenario_explicit' || binding.reasoningSource === 'model_default'
  );
}

function buildUnsupportedReasoningEffortError(params: {
  readonly binding: ResolvedModelBinding;
  readonly traceId: string;
  readonly cause: unknown;
  readonly upstreamMessage?: string | undefined;
}): AiloraError {
  const { binding, traceId, cause, upstreamMessage } = params;
  const modelId = binding.candidate.modelId;
  const level = binding.reasoningLevel;
  const sourceLabel =
    binding.reasoningSource === 'scenario_explicit'
      ? `scenario "${binding.scenario ?? 'active'}"`
      : `model "${modelId}"`;
  const upstreamSuffix = upstreamMessage ? ` Upstream error: ${upstreamMessage}` : '';
  return new AiloraError(
    'ERR_LLM_INVALID',
    `Configured reasoning_effort="${level}" for ${sourceLabel} (model "${modelId}") is unsupported by this endpoint. Ailora will not silently downgrade your configured reasoning_effort; adjust the reasoning level in Settings or select an endpoint/model that supports it.${upstreamSuffix}`,
    {
      traceId,
      httpStatus: 400,
      retryable: false,
      details: {
        reason: 'reasoning_effort_unsupported',
        model_id: modelId,
        reasoning_effort: level,
        reasoning_source: binding.reasoningSource,
      },
      cause,
    },
  );
}

/**
 * Returns true when the resolved Anthropic Messages route has extended or adaptive thinking
 * enabled (explicit `thinking: { type: 'enabled' | 'adaptive' }`, explicit `effort`, or
 * model-default reasoning on a thinking-capable Anthropic model without `thinking: disabled`).
 */
export function isAnthropicThinkingActive(
  binding: Pick<ResolvedModelBinding, 'candidate' | 'outputPolicy'>,
  providerOptions: Record<string, Record<string, unknown>> | undefined,
): boolean {
  const protocol = resolveApiProtocol(binding.candidate.provider, binding.candidate.apiProtocol);
  if (protocol !== 'anthropic_messages') return false;
  const anthropic = providerOptions?.['anthropic'];
  const thinking = anthropic?.['thinking'];
  if (thinking && typeof thinking === 'object' && !Array.isArray(thinking)) {
    const type = (thinking as { readonly type?: unknown }).type;
    if (type === 'disabled') return false;
    if (type === 'enabled' || type === 'adaptive') return true;
  }
  if (typeof anthropic?.['effort'] === 'string' && anthropic['effort'].trim().length > 0) {
    return true;
  }
  return binding.outputPolicy.reasoningEnabled;
}

/**
 * Adapts caller `toolChoice` to Anthropic thinking constraints (extended & adaptive thinking
 * forbid forced `any` / `tool` choices, while supporting `'auto'` and `'none'`) and handles
 * one-shot HTTP 400 fallback retries when a provider/relay rejects `tool_choice` with thinking.
 */
export function resolveEffectiveToolChoice(params: {
  readonly toolChoice: GenerateChatRequest['toolChoice'];
  readonly binding: Pick<ResolvedModelBinding, 'candidate' | 'outputPolicy'>;
  readonly providerOptions: Record<string, Record<string, unknown>> | undefined;
  readonly stripFields?: ReadonlySet<string> | undefined;
}): {
  readonly toolChoice: GenerateChatRequest['toolChoice'];
  readonly omitToolsForNoneFallback: boolean;
} {
  const { toolChoice, binding, providerOptions, stripFields } = params;
  if (toolChoice === undefined) {
    return { toolChoice: undefined, omitToolsForNoneFallback: false };
  }
  const anthropicThinking = isAnthropicThinkingActive(binding, providerOptions);
  const toolChoiceRejected = stripFields?.has('tool_choice') === true;

  if (toolChoice === 'required' || (typeof toolChoice === 'object' && toolChoice !== null)) {
    if (anthropicThinking || toolChoiceRejected) {
      return { toolChoice: 'auto', omitToolsForNoneFallback: false };
    }
    return { toolChoice, omitToolsForNoneFallback: false };
  }

  if (toolChoice === 'none') {
    if (toolChoiceRejected) {
      return { toolChoice: undefined, omitToolsForNoneFallback: true };
    }
    return { toolChoice: 'none', omitToolsForNoneFallback: false };
  }

  return { toolChoice, omitToolsForNoneFallback: false };
}

/**
 * AI SDK skips client tool execution when a provider response is truncated (`length`) or ends
 * early while still containing tool calls. The returned responseMessages can therefore contain
 * tool calls without matching tool results; replaying them in the next round throws
 * `AI_MissingToolResultsError` and loses the whole run. Patch each assistant tool-call gap with
 * an explicit synthetic error result so the next model round can recover with a smaller retry.
 */
export function completeMissingToolResults(
  responseMessages: readonly ModelMessage[],
): ModelMessage[] {
  const completed: ModelMessage[] = [];
  for (let index = 0; index < responseMessages.length; index += 1) {
    const message = responseMessages[index];
    if (!message) continue;
    completed.push(message);
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const pendingToolCalls = new Map<string, string>();
    for (const part of message.content as unknown[]) {
      if (!part || typeof part !== 'object') continue;
      const record = part as {
        readonly type?: unknown;
        readonly toolCallId?: unknown;
        readonly toolName?: unknown;
        readonly providerExecuted?: unknown;
      };
      if (
        record.type === 'tool-call' &&
        !record.providerExecuted &&
        typeof record.toolCallId === 'string' &&
        typeof record.toolName === 'string'
      ) {
        pendingToolCalls.set(record.toolCallId, record.toolName);
      }
    }
    if (pendingToolCalls.size === 0) continue;
    let nextIndex = index + 1;
    while (nextIndex < responseMessages.length) {
      const toolMessage = responseMessages[nextIndex];
      if (!toolMessage || toolMessage.role !== 'tool') break;
      completed.push(toolMessage);
      if (Array.isArray(toolMessage.content)) {
        for (const part of toolMessage.content as unknown[]) {
          if (!part || typeof part !== 'object') continue;
          const record = part as { readonly type?: unknown; readonly toolCallId?: unknown };
          if (record.type === 'tool-result' && typeof record.toolCallId === 'string') {
            pendingToolCalls.delete(record.toolCallId);
          }
        }
      }
      nextIndex += 1;
    }
    if (pendingToolCalls.size > 0) {
      const missingContent = [...pendingToolCalls.entries()].map(([toolCallId, toolName]) => ({
        type: 'tool-result' as const,
        toolCallId,
        toolName,
        output: {
          type: 'error-text' as const,
          value:
            'This tool call was not executed because the previous response ended before completion (for example it hit the output token limit). Retry with a smaller input or split the work into smaller calls.',
        },
      }));
      completed.push({ role: 'tool', content: missingContent } as ModelMessage);
    }
    index = nextIndex - 1;
  }
  return completed;
}

export interface GenerateAttemptExecutionState {
  sawStepActivity: boolean;
  completedResponseMessages: ModelMessage[];
  openStepExecutedTool: boolean;
}

export interface GatewayStreamExecDeps {
  readonly db: DatabaseSync;
  readonly routing: GatewayRoutingState;
  readonly cacheTracker: GatewayCacheTracker;
  readonly maxAttemptsPerRoute: number;
  readonly useStreamingInGenerateText: boolean | undefined;
  readonly hasCustomLanguageModelResolver: boolean;
  readonly getLanguageModel: (
    route: ModelRouteCandidate,
    runtimeOptions?: CreateLanguageModelRuntimeOptions,
  ) => Promise<LanguageModel>;
  readonly wrapLanguageModelForAdmission: (
    model: LanguageModel,
    candidate: ModelRouteCandidate,
    req: GenerateChatRequest,
    layer: ModelLayer,
  ) => LanguageModel;
  readonly recordUsageRow: (entry: UsageRowEntry) => void;
}

type DegenerateHit = NonNullable<
  ReturnType<ReturnType<typeof createDegenerateStreamDetector>['push']>
>;

function buildAndRecordDegenerateStreamError(params: {
  readonly db: DatabaseSync;
  readonly hit: DegenerateHit;
  readonly elapsedMs: number;
  readonly attempt: number;
  readonly candidate: ModelRouteCandidate;
  readonly req: GenerateChatRequest;
  readonly layer: ModelLayer;
  readonly streamedChars?: number | undefined;
}): AiloraError {
  const { db, hit, elapsedMs, attempt, candidate, req, layer, streamedChars } = params;
  const degenerateError = new AiloraError(
    'ERR_LLM_DEGENERATE_STREAM',
    `Aborted degenerate repetitive stream on channel "${hit.channel}" (${hit.reason ?? 'repetition'}, compression=${hit.compressionRatio.toFixed(3)})`,
    {
      traceId: req.traceId,
      details: {
        timeout_phase: 'degenerate_stream',
        channel: hit.channel,
        reason: hit.reason,
        period: hit.period,
        shingle_uniqueness: hit.shingleUniqueness,
        compression_ratio: hit.compressionRatio,
        channel_chars: hit.channelChars,
        ...(streamedChars !== undefined ? { streamed_chars: streamedChars } : {}),
      },
    },
  );
  recordFetchTelemetryEvent(db, {
    telemetry: {
      requestStartedAt: new Date(Date.now() - elapsedMs).toISOString(),
      headersMs: null,
      firstChunkMs: null,
      streamMs: elapsedMs,
      totalMs: elapsedMs,
      timeoutPhase: 'degenerate_stream',
      httpStatus: null,
      ok: false,
    },
    attempt,
    candidate,
    req,
    layer,
  });
  return degenerateError;
}

interface GenerateChatWithOptionsResult {
  readonly text: string;
  readonly totalUsage: LanguageModelUsage;
  readonly steps: ReadonlyArray<{
    readonly usage: LanguageModelUsage;
    readonly text?: string | undefined;
  }>;
  readonly responseMessages: readonly unknown[];
  readonly persistedSteps: {
    readonly count: number;
    readonly costUsd: number;
    readonly thinkingTokens: number;
  };
}

async function executeGenerateChatWithOptions(
  deps: GatewayStreamExecDeps,
  params: {
    readonly req: GenerateChatRequest;
    readonly binding: ResolvedModelBinding;
    readonly attempt: number;
    readonly layer: ModelLayer;
    readonly usageScope: UsageScope;
    readonly sortedTools: ToolSet | undefined;
    readonly toolOrder: readonly string[] | undefined;
    readonly toolsSha256: string;
    readonly stripFields: ReadonlySet<string>;
    readonly hinted: {
      readonly system: string | undefined;
      readonly messages: ModelMessage[] | undefined;
    };
    readonly state: GenerateAttemptExecutionState;
    readonly overrideStrip?: ReadonlySet<string> | undefined;
  },
): Promise<GenerateChatWithOptionsResult> {
  const {
    req,
    binding,
    attempt,
    layer,
    usageScope,
    sortedTools,
    toolOrder,
    toolsSha256,
    stripFields,
    hinted,
    state,
    overrideStrip,
  } = params;
  const candidate = binding.candidate;

  state.sawStepActivity = false;
  state.completedResponseMessages = [];
  state.openStepExecutedTool = false;
  let executeSawStreamError = false;
  const completedStepBuckets = new Map<number, ModelMessage[]>();
  let nextFallbackStepIdx = 0;
  const activeStrip = overrideStrip ?? stripFields;
  const runtimeOpts: CreateLanguageModelRuntimeOptions = {
    ...(req.cacheKey && !activeStrip.has('prompt_cache_key')
      ? { promptCacheKey: req.cacheKey }
      : {}),
    ...(activeStrip.size > 0 ? { stripBodyFields: activeStrip } : {}),
    onFetchTelemetry: (telemetry) =>
      recordFetchTelemetryEvent(deps.db, {
        telemetry,
        attempt,
        candidate,
        req,
        layer,
      }),
  };
  const resolvedModel = await deps.getLanguageModel(candidate, runtimeOpts);
  const model = deps.wrapLanguageModelForAdmission(resolvedModel, candidate, req, layer);
  const providerOptions = buildProviderOptionsForRoute(candidate, {
    cacheKey: req.cacheKey,
    stripFields: activeStrip,
    preserveExplicitReasoning: isUserConfiguredReasoning(binding),
  });
  const { toolChoice: effectiveToolChoice, omitToolsForNoneFallback } = resolveEffectiveToolChoice({
    toolChoice: req.toolChoice,
    binding,
    providerOptions,
    stripFields: activeStrip,
  });
  const effectiveTools = omitToolsForNoneFallback ? undefined : sortedTools;
  const { initialMaxOutputTokens, stopConditions, prepareStep } = buildStepExecutionControls(
    deps.db,
    {
      req,
      binding,
      layer,
      providerOptions,
      hinted,
      sortedTools: effectiveTools,
    },
  );
  const commonCallOptions = {
    model,
    ...(hinted.messages && hinted.messages.length > 0
      ? { messages: hinted.messages }
      : { prompt: req.prompt ?? '' }),
    allowSystemInMessages: true,
    maxRetries: 0,
    ...(hinted.system !== undefined ? { system: hinted.system } : {}),
    ...(effectiveTools !== undefined
      ? {
          tools: effectiveTools,
          ...(toolOrder && toolOrder.length > 0 ? { toolOrder } : {}),
          ...(effectiveToolChoice !== undefined ? { toolChoice: effectiveToolChoice } : {}),
          stopWhen: stopConditions,
          ...(prepareStep ? { prepareStep } : {}),
          onToolExecutionStart: (event: unknown) => {
            state.sawStepActivity = true;
            state.openStepExecutedTool = true;
            const toolCall = (
              event as {
                readonly toolCall?: {
                  readonly toolName?: unknown;
                  readonly toolCallId?: unknown;
                  readonly input?: unknown;
                };
              }
            ).toolCall;
            if (toolCall && typeof toolCall.toolName === 'string') {
              req.onToolExecutionStart?.({
                toolName: toolCall.toolName,
                ...(typeof toolCall.toolCallId === 'string'
                  ? { toolCallId: toolCall.toolCallId }
                  : {}),
                input: toolCall.input,
              });
            }
          },
        }
      : {}),
    onStepFinish: (step: {
      readonly stepNumber?: number | undefined;
      readonly finishReason?: string | undefined;
      readonly text: string;
      readonly reasoningText?: string | undefined;
      readonly toolCalls: readonly { readonly toolName: string }[];
      readonly toolResults: readonly unknown[];
      readonly files: readonly unknown[];
      readonly sources: readonly unknown[];
      readonly response?: { readonly messages?: readonly unknown[] | undefined } | undefined;
    }) => {
      const stepFailed = step.finishReason === 'error' || executeSawStreamError;
      const toolNames = extractStepToolNames(step);
      const rawStepMessages = step.response?.messages;
      const hasStepMessages = Array.isArray(rawStepMessages) && rawStepMessages.length > 0;
      if (
        step.text.length > 0 ||
        (step.reasoningText?.length ?? 0) > 0 ||
        toolNames.length > 0 ||
        step.toolResults.length > 0 ||
        step.files.length > 0 ||
        step.sources.length > 0 ||
        hasStepMessages
      ) {
        state.sawStepActivity = true;
      }
      if (!stepFailed) {
        if (hasStepMessages) {
          const bucketKey =
            typeof step.stepNumber === 'number' && Number.isFinite(step.stepNumber)
              ? step.stepNumber
              : nextFallbackStepIdx++;
          completedStepBuckets.set(bucketKey, [...(rawStepMessages as readonly ModelMessage[])]);
          const orderedKeys = [...completedStepBuckets.keys()].sort((a, b) => a - b);
          const flattened: ModelMessage[] = [];
          for (const key of orderedKeys) {
            const bucket = completedStepBuckets.get(key);
            if (bucket) flattened.push(...bucket);
          }
          state.completedResponseMessages = completeMissingToolResults(flattened);
        }
        if (!state.openStepExecutedTool || hasStepMessages) {
          state.openStepExecutedTool = false;
        }
      }
      req.onStepFinish?.({ toolNames });
    },
    ...(providerOptions !== undefined ? { providerOptions } : {}),
    maxOutputTokens: initialMaxOutputTokens,
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.abortSignal !== undefined ? { abortSignal: req.abortSignal } : {}),
  };

  const useStreamingTransport =
    req.outputSchema === undefined &&
    (deps.useStreamingInGenerateText ?? !deps.hasCustomLanguageModelResolver);
  if (useStreamingTransport) {
    // ADR-0116 K3: consume `fullStream` frame by frame so we emit throttled live
    // phase/byte progress, immediately persist each completed step's real `model_usage`
    // and latency on `'finish-step'`, and terminate degenerate repetition loops cleanly.
    let streamError: unknown;
    const degenerateAbortController = new AbortController();
    const combinedSignal = req.abortSignal
      ? AbortSignal.any([req.abortSignal, degenerateAbortController.signal])
      : degenerateAbortController.signal;
    try {
      const streamHandle = streamText({
        ...commonCallOptions,
        abortSignal: combinedSignal,
        onError: (event) => {
          executeSawStreamError = true;
          if (streamError === undefined) streamError = event.error;
        },
      });

      const callStartedAtMs = performance.now();
      let stepIndex = 0;
      let stepStartedAtMs = callStartedAtMs;
      let currentPhase: 'thinking' | 'writing_tool' = 'thinking';
      let currentToolName: string | undefined;
      const toolNameByInputId = new Map<string, string>();
      let streamedChars = 0;
      let streamedBytes = 0;
      let lastProgressEmitMs = 0;
      let lastEmittedPhase: 'thinking' | 'writing_tool' | null = null;
      let lastEmittedToolName: string | undefined;
      let stepTextBuffer = '';
      let persistedStepCount = 0;
      let persistedCostUsd = 0;
      let persistedThinkingTokens = 0;
      const repetitionDetector = createDegenerateStreamDetector();

      const emitProgress = (force = false): void => {
        if (!req.onStreamProgress) return;
        const now = performance.now();
        const phaseChanged =
          lastEmittedPhase !== currentPhase || lastEmittedToolName !== currentToolName;
        if (!force && !phaseChanged && now - lastProgressEmitMs < STREAM_PROGRESS_THROTTLE_MS) {
          return;
        }
        lastProgressEmitMs = now;
        lastEmittedPhase = currentPhase;
        lastEmittedToolName = currentToolName;
        try {
          req.onStreamProgress({
            phase: currentPhase,
            stepIndex,
            ...(currentToolName !== undefined ? { toolName: currentToolName } : {}),
            streamedChars,
            streamedBytes,
            elapsedMs: Math.max(0, Math.round(now - callStartedAtMs)),
          });
        } catch {
          // Progress callbacks must never disrupt LLM transport.
        }
      };

      const checkDegeneracy = (channel: string, delta: string): void => {
        const hit = repetitionDetector.push(channel, delta);
        if (!hit) return;
        const elapsedMs = Math.max(0, Math.round(performance.now() - callStartedAtMs));
        const degenerateError = buildAndRecordDegenerateStreamError({
          db: deps.db,
          hit,
          elapsedMs,
          attempt,
          candidate,
          req,
          layer,
          streamedChars,
        });
        degenerateAbortController.abort(degenerateError);
        throw degenerateError;
      };

      for await (const part of streamHandle.fullStream) {
        switch (part.type) {
          case 'start-step': {
            stepStartedAtMs = performance.now();
            currentPhase = 'thinking';
            currentToolName = undefined;
            toolNameByInputId.clear();
            stepTextBuffer = '';
            repetitionDetector.resetStep();
            break;
          }
          case 'reasoning-start': {
            currentPhase = 'thinking';
            currentToolName = undefined;
            emitProgress(true);
            break;
          }
          case 'reasoning-delta': {
            const delta = part.text;
            if (delta.length > 0) {
              streamedChars += delta.length;
              streamedBytes += Buffer.byteLength(delta, 'utf8');
              currentPhase = 'thinking';
              currentToolName = undefined;
              checkDegeneracy('reasoning', delta);
              emitProgress();
            }
            break;
          }
          case 'text-delta': {
            const delta = part.text;
            if (delta.length > 0) {
              streamedChars += delta.length;
              streamedBytes += Buffer.byteLength(delta, 'utf8');
              stepTextBuffer += delta;
              if (toolNameByInputId.size === 0) {
                currentPhase = 'thinking';
                currentToolName = undefined;
              }
              checkDegeneracy('text', delta);
              emitProgress();
            }
            break;
          }
          case 'tool-input-start': {
            toolNameByInputId.set(part.id, part.toolName);
            currentPhase = 'writing_tool';
            currentToolName = part.toolName;
            repetitionDetector.resetChannel(`toolInput:${part.id}`);
            emitProgress(true);
            break;
          }
          case 'tool-input-delta': {
            const delta = part.delta;
            if (delta.length > 0) {
              streamedChars += delta.length;
              streamedBytes += Buffer.byteLength(delta, 'utf8');
              currentPhase = 'writing_tool';
              const activeToolName = toolNameByInputId.get(part.id);
              if (activeToolName !== undefined) {
                currentToolName = activeToolName;
              }
              checkDegeneracy(`toolInput:${part.id}`, delta);
              emitProgress();
            }
            break;
          }
          case 'tool-input-end': {
            toolNameByInputId.delete(part.id);
            repetitionDetector.resetChannel(`toolInput:${part.id}`);
            break;
          }
          case 'tool-call': {
            state.sawStepActivity = true;
            break;
          }
          case 'finish-step': {
            const stepLatencyMs = Math.max(1, Math.round(performance.now() - stepStartedAtMs));
            const stepTokens = normalizeUsage(part.usage);
            const hasStepUsage =
              stepTokens.inputTokens > 0 ||
              stepTokens.outputTokens > 0 ||
              stepTokens.cacheReadTokens > 0 ||
              stepTokens.cacheWriteTokens > 0 ||
              part.finishReason !== 'error';
            if (hasStepUsage) {
              const stepCostUsd = estimateCostUsd(candidate, {
                ...stepTokens,
                timestamp: new Date().toISOString(),
              });
              const stepThinkingTokens =
                stepTokens.reasoningTokens > 0
                  ? stepTokens.reasoningTokens
                  : stepTextBuffer
                    ? extractThinkBlocks(stepTextBuffer).estimatedThinkingTokens
                    : 0;
              const { cacheStatus, cacheBreakReason } =
                deps.cacheTracker.computePrefixBreakAndStatus({
                  req,
                  candidate,
                  layer,
                  tokens: stepTokens,
                  toolsSha256,
                });
              deps.recordUsageRow({
                runId: req.runId,
                plane: req.plane,
                layer,
                usageScope,
                provider: candidate.provider,
                model: candidate.modelId,
                inputTokens: stepTokens.inputTokens,
                outputTokens: stepTokens.outputTokens,
                cacheReadTokens: stepTokens.cacheReadTokens,
                cacheWriteTokens: stepTokens.cacheWriteTokens,
                thinkingTokens: stepThinkingTokens,
                cacheStatus,
                cacheBreakReason,
                reasoningEffort: candidate.reasoningEffort ?? 'default',
                latencyMs: stepLatencyMs,
                costUsd: stepCostUsd,
              });
              persistedStepCount += 1;
              persistedCostUsd += stepCostUsd;
              persistedThinkingTokens += stepThinkingTokens;
            }
            stepIndex += 1;
            stepTextBuffer = '';
            toolNameByInputId.clear();
            repetitionDetector.resetStep();
            break;
          }
          case 'error': {
            executeSawStreamError = true;
            if (streamError === undefined) streamError = part.error;
            degenerateAbortController.abort(streamError);
            throw streamError;
          }
          default:
            break;
        }
      }

      if (streamError !== undefined) {
        throw streamError;
      }
      const [text, totalUsage, steps, responseMessages] = await Promise.all([
        streamHandle.text,
        streamHandle.totalUsage,
        streamHandle.steps,
        streamHandle.responseMessages,
      ]);
      return {
        text,
        totalUsage,
        steps,
        responseMessages,
        persistedSteps: {
          count: persistedStepCount,
          costUsd: Math.round(persistedCostUsd * 1_000_000) / 1_000_000,
          thinkingTokens: persistedThinkingTokens,
        },
      };
    } catch (err) {
      if (!degenerateAbortController.signal.aborted) {
        degenerateAbortController.abort(err);
      }
      throw err;
    }
  }

  const generated = await generateText(commonCallOptions);
  return {
    text: generated.text,
    totalUsage: generated.totalUsage,
    steps: generated.steps,
    responseMessages: generated.responseMessages,
    persistedSteps: { count: 0, costUsd: 0, thinkingTokens: 0 },
  };
}

export async function executeGenerateChatAttempt(
  deps: GatewayStreamExecDeps,
  params: {
    readonly req: GenerateChatRequest;
    readonly binding: ResolvedModelBinding;
    readonly attempt: number;
    readonly startedAt: number;
    readonly layer: ModelLayer;
    readonly usageScope: UsageScope;
    readonly sortedTools: ToolSet | undefined;
    readonly toolOrder: readonly string[] | undefined;
    readonly toolsSha256: string;
    readonly state: GenerateAttemptExecutionState;
    readonly reasoningRepairState: { didRepair: boolean };
  },
): Promise<GenerateChatResponse> {
  const {
    req,
    binding,
    attempt,
    startedAt,
    layer,
    usageScope,
    sortedTools,
    toolOrder,
    toolsSha256,
    state,
    reasoningRepairState,
  } = params;
  const candidate = binding.candidate;
  const stripFields = deps.routing.getStripFieldsForRoute(candidate);
  const computeHinted = (activeStrip: ReadonlySet<string>) =>
    applyProviderCacheHints(
      activeStrip.has('cache_control')
        ? {
            ...candidate,
            capabilities: { ...(candidate.capabilities ?? {}), promptCaching: false },
          }
        : candidate,
      req.system,
      req.messages,
      req.systemBlocks,
    );
  let hinted = computeHinted(stripFields);

  const executeWithOptions = (overrideStrip?: ReadonlySet<string>) =>
    executeGenerateChatWithOptions(deps, {
      req,
      binding,
      attempt,
      layer,
      usageScope,
      sortedTools,
      toolOrder,
      toolsSha256,
      stripFields,
      hinted,
      state,
      overrideStrip,
    });

  let result;
  try {
    result = await executeWithOptions();
  } catch (innerErr) {
    const details = classifyErrorDetails(innerErr, req.traceId);
    if (
      details.error.code === 'ERR_LLM_OUTPUT_BUDGET' ||
      details.error.code === 'ERR_LLM_DEGENERATE_STREAM'
    ) {
      throw details.error;
    }
    if (details.reasoningReplayRejected) {
      // Provider rejected historical reasoning/signature metadata. Repair the history
      // projection (persisting a deterministic rejected marker on caller-owned worker
      // messages) instead of stripping the user's reasoning_effort setting.
      if (reasoningRepairState.didRepair || state.sawStepActivity) throw details.error;
      reasoningRepairState.didRepair = true;
      const repaired = repairRejectedReasoningHistory(
        (req.messages ?? []) as unknown[],
        resolveApiProtocol(candidate.provider, candidate.apiProtocol),
      );
      if (repaired === 0) throw details.error;
      hinted = computeHinted(stripFields);
      result = await executeWithOptions();
    } else if (details.error.httpStatus === 400 && !state.sawStepActivity) {
      const hint = details.rejectedFieldHint;
      if (!hint) throw details.error;
      if (hint === 'reasoning_effort' && isUserConfiguredReasoning(binding)) {
        throw buildUnsupportedReasoningEffortError({
          binding,
          traceId: req.traceId,
          cause: innerErr,
          upstreamMessage: details.error.message,
        });
      }
      stripFields.add(hint);
      if (PERSISTABLE_UNFIT_FIELDS.has(hint)) {
        deps.routing.persistUnfitField(candidate, hint);
      }
      if (hint === 'cache_control') {
        hinted = computeHinted(stripFields);
      }
      result = await executeWithOptions(stripFields);
    } else {
      throw innerErr;
    }
  }

  const allowReplacement = requestMentionsReplacementChar(req.messages, req.prompt);
  // ADR-0041 §8: generateText projects all unstructured model output through the single
  // canonical boundary. Structured JSON envelopes stay transport-safe until parsed so
  // control markers inside the JSON string never corrupt the envelope.
  const cleanText =
    req.outputSchema !== undefined
      ? projectTransportText(result.text, allowReplacement)
      : projectModelText(result.text, { allowReplacementChar: allowReplacement });
  const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
  const tokens = normalizeUsage(result.totalUsage);
  let costUsd: number;
  let thinkStats: number;
  if (result.persistedSteps.count > 0 && result.persistedSteps.count >= result.steps.length) {
    costUsd = result.persistedSteps.costUsd;
    thinkStats = result.persistedSteps.thinkingTokens;
  } else {
    const unpersistedSteps =
      result.persistedSteps.count > 0
        ? result.steps.slice(result.persistedSteps.count)
        : result.steps;
    const remainderTotalTokens =
      result.persistedSteps.count > 0 && unpersistedSteps.length === 1
        ? normalizeUsage(unpersistedSteps[0]?.usage)
        : tokens;
    const usageRecord = recordStepUsages({
      cacheTracker: deps.cacheTracker,
      recordUsageRow: deps.recordUsageRow,
      req,
      candidate,
      layer,
      latencyMs,
      totalTokens: remainderTotalTokens,
      toolsSha256,
      steps: unpersistedSteps.map((step) => ({
        usage: step.usage,
        text: step.text,
      })),
    });
    costUsd =
      Math.round((result.persistedSteps.costUsd + usageRecord.costUsd) * 1_000_000) / 1_000_000;
    thinkStats = result.persistedSteps.thinkingTokens + usageRecord.thinkingTokens;
  }

  deps.routing.clearRouteCooldown(candidate);
  return {
    text: cleanText,
    provider: candidate.provider,
    model: candidate.modelId,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    cacheReadTokens: tokens.cacheReadTokens,
    cacheWriteTokens: tokens.cacheWriteTokens,
    reasoningTokens: thinkStats,
    costUsd,
    latencyMs,
    responseMessages: completeMissingToolResults(
      result.responseMessages as unknown as ModelMessage[],
    ),
  };
}

export async function executeStreamChat(
  deps: GatewayStreamExecDeps,
  params: {
    readonly req: GenerateChatRequest;
    readonly candidates: readonly ResolvedModelBinding[];
  },
): Promise<StreamChatHandle> {
  const { req, candidates } = params;
  const layer = resolveLayerFromRequest(req.layer, req.plane);
  const { sortedTools, toolOrder, toolsSha256 } = canonicalizeToolsForCache(req.tools);
  const startedAt = performance.now();
  const allowReplacement = requestMentionsReplacementChar(req.messages, req.prompt);
  const createStreamProjector = (): { push(chunk: string): string; flush(): string } =>
    req.outputSchema !== undefined
      ? new TransportTextProjector(allowReplacement)
      : createModelTextProjector({ allowReplacementChar: allowReplacement });
  let candidateIndex = 0;
  let sawStepActivity = false;
  const failedSignatures = new Set<string>();

  const recordFailure = (
    candidate: ModelRouteCandidate,
    details: ReturnType<typeof classifyErrorDetails>,
  ): void => {
    if (req.abortSignal?.aborted) return;
    if (details.cooldownMs > 0) {
      const signature = deps.routing.markRouteCooldown(
        candidate,
        details.errorClass,
        details.cooldownMs,
      );
      failedSignatures.add(signature);
    }
  };

  const createSlot = (binding: ResolvedModelBinding) => {
    const candidate = binding.candidate;
    const stripFields = deps.routing.getStripFieldsForRoute(candidate);
    const computeHinted = (activeStrip: ReadonlySet<string>) =>
      applyProviderCacheHints(
        activeStrip.has('cache_control')
          ? {
              ...candidate,
              capabilities: { ...(candidate.capabilities ?? {}), promptCaching: false },
            }
          : candidate,
        req.system,
        req.messages,
        req.systemBlocks,
      );
    let hinted = computeHinted(stripFields);
    let streamError: unknown = null;
    let didRepairReasoning = false;
    let slotAttempt = 0;
    let activeAbortController: AbortController | null = null;
    const repairReasoning = (): boolean => {
      if (didRepairReasoning) return false;
      didRepairReasoning = true;
      const repaired = repairRejectedReasoningHistory(
        (req.messages ?? []) as unknown[],
        resolveApiProtocol(candidate.provider, candidate.apiProtocol),
      );
      if (repaired === 0) return false;
      // Repair is persisted on caller-owned worker messages and the cache hints are
      // recomputed so the retried request uses the same deterministic repaired prefix.
      hinted = computeHinted(stripFields);
      return true;
    };
    const open = async (activeStrip: ReadonlySet<string>) => {
      streamError = null;
      if (activeStrip.has('cache_control')) {
        hinted = computeHinted(activeStrip);
      }
      const currentAttempt = (slotAttempt += 1);
      const slotAbortController = new AbortController();
      activeAbortController = slotAbortController;
      const combinedSignal = req.abortSignal
        ? AbortSignal.any([req.abortSignal, slotAbortController.signal])
        : slotAbortController.signal;
      const runtimeOpts: CreateLanguageModelRuntimeOptions = {
        ...(req.cacheKey && !activeStrip.has('prompt_cache_key')
          ? { promptCacheKey: req.cacheKey }
          : {}),
        ...(activeStrip.size > 0 ? { stripBodyFields: activeStrip } : {}),
        onFetchTelemetry: (telemetry) =>
          recordFetchTelemetryEvent(deps.db, {
            telemetry,
            attempt: currentAttempt,
            candidate,
            req,
            layer,
          }),
      };
      const resolvedModel = await deps.getLanguageModel(candidate, runtimeOpts);
      const model = deps.wrapLanguageModelForAdmission(resolvedModel, candidate, req, layer);
      const providerOptions = buildProviderOptionsForRoute(candidate, {
        cacheKey: req.cacheKey,
        stripFields: activeStrip,
        preserveExplicitReasoning: isUserConfiguredReasoning(binding),
      });
      const { toolChoice: effectiveToolChoice, omitToolsForNoneFallback } =
        resolveEffectiveToolChoice({
          toolChoice: req.toolChoice,
          binding,
          providerOptions,
          stripFields: activeStrip,
        });
      const effectiveTools = omitToolsForNoneFallback ? undefined : sortedTools;
      const {
        initialMaxOutputTokens: wireMaxOutputTokens,
        stopConditions,
        prepareStep,
      } = buildStepExecutionControls(deps.db, {
        req,
        binding,
        layer,
        providerOptions,
        hinted,
        sortedTools: effectiveTools,
      });

      return streamText({
        model,
        ...(hinted.messages && hinted.messages.length > 0
          ? { messages: hinted.messages }
          : { prompt: req.prompt ?? '' }),
        allowSystemInMessages: true,
        maxRetries: 0,
        ...(hinted.system !== undefined ? { system: hinted.system } : {}),
        ...(req.outputSchema !== undefined
          ? {
              output: Output.object({
                schema: req.outputSchema,
                name: 'main_turn_response',
                description:
                  'Structured direct-turn response with conversational reply_text and receipt-backed action_claims.',
              }),
            }
          : {}),
        ...(effectiveTools !== undefined
          ? {
              tools: effectiveTools,
              ...(toolOrder && toolOrder.length > 0 ? { toolOrder } : {}),
              ...(effectiveToolChoice !== undefined ? { toolChoice: effectiveToolChoice } : {}),
              stopWhen: stopConditions,
              ...(prepareStep ? { prepareStep } : {}),
              // Mark activity as soon as a tool starts executing so a later stream failure can
              // never fail over and re-run a possibly side-effecting tool call.
              onToolExecutionStart: (event) => {
                sawStepActivity = true;
                const toolCall = (
                  event as {
                    readonly toolCall?: {
                      readonly toolName?: unknown;
                      readonly toolCallId?: unknown;
                      readonly input?: unknown;
                    };
                  }
                ).toolCall;
                if (toolCall && typeof toolCall.toolName === 'string') {
                  req.onToolExecutionStart?.({
                    toolName: toolCall.toolName,
                    ...(typeof toolCall.toolCallId === 'string'
                      ? { toolCallId: toolCall.toolCallId }
                      : {}),
                    input: toolCall.input,
                  });
                }
              },
            }
          : {}),
        ...(req.onStepFinish !== undefined || sortedTools !== undefined
          ? {
              onStepFinish: (step) => {
                const toolNames = extractStepToolNames(step);
                // AI SDK emits an empty step (and still calls onStepFinish) when the provider
                // sends an async error part after HTTP 200. Only real output/tool activity is
                // allowed to block a pre-output failover.
                if (
                  step.text.length > 0 ||
                  (step.reasoningText?.length ?? 0) > 0 ||
                  toolNames.length > 0 ||
                  step.toolResults.length > 0 ||
                  step.files.length > 0 ||
                  step.sources.length > 0
                ) {
                  sawStepActivity = true;
                }
                req.onStepFinish?.({ toolNames });
              },
            }
          : {}),
        // The AI SDK delivers provider stream failures asynchronously through onError and
        // ends textStream quietly; record it so the iterator can fail over before any output.
        onError: (event) => {
          streamError = event.error;
        },
        ...(providerOptions !== undefined ? { providerOptions } : {}),
        maxOutputTokens: wireMaxOutputTokens,
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        abortSignal: combinedSignal,
      });
    };
    return {
      binding,
      candidate,
      stripFields,
      get hinted() {
        return hinted;
      },
      open,
      repairReasoning,
      getError: () => streamError,
      abortActive: (reason: unknown) => {
        activeAbortController?.abort(reason);
      },
      getAttempt: () => slotAttempt,
    };
  };

  type Slot = ReturnType<typeof createSlot>;
  type OpenedStream = Awaited<ReturnType<Slot['open']>>;

  let activeSlot: Slot = createSlot(candidates[0]!);
  let activeResult!: OpenedStream;
  let initialOpenAttempt = 1;
  let initialRetriedOn400 = false;
  // If the chosen profile rejects the initial request (e.g. transient rate/network error,
  // exhausted balance, bad key, unsupported field), retry transient errors with backoff on
  // the same route before failing over to the next configured candidate.
  for (;;) {
    try {
      activeResult = await activeSlot.open(activeSlot.stripFields);
      break;
    } catch (err) {
      const details = classifyErrorDetails(err, req.traceId);
      if (req.abortSignal?.aborted) {
        throw details.error;
      }
      recordFailure(activeSlot.candidate, details);
      if (details.reasoningReplayRejected && !sawStepActivity && activeSlot.repairReasoning()) {
        continue;
      }
      if (
        !sawStepActivity &&
        !initialRetriedOn400 &&
        details.error.httpStatus === 400 &&
        details.rejectedFieldHint
      ) {
        const hint = details.rejectedFieldHint;
        if (hint === 'reasoning_effort' && isUserConfiguredReasoning(activeSlot.binding)) {
          throw buildUnsupportedReasoningEffortError({
            binding: activeSlot.binding,
            traceId: req.traceId,
            cause: err,
            upstreamMessage: details.error.message,
          });
        }
        initialRetriedOn400 = true;
        activeSlot.stripFields.add(hint);
        if (PERSISTABLE_UNFIT_FIELDS.has(hint)) {
          deps.routing.persistUnfitField(activeSlot.candidate, hint);
        }
        continue;
      }
      const transientOpenRetryable =
        details.error.retryable &&
        details.errorClass !== 'auth' &&
        details.errorClass !== 'billing' &&
        details.errorClass !== 'quota' &&
        initialOpenAttempt < deps.maxAttemptsPerRoute;
      if (transientOpenRetryable) {
        const retryDelayMs = deps.routing.computeRetryDelayMs(initialOpenAttempt, details);
        initialOpenAttempt += 1;
        await sleepWithAbort(retryDelayMs, req.abortSignal);
        continue;
      }
      let nextSlot: Slot | null = null;
      while (candidateIndex + 1 < candidates.length) {
        candidateIndex += 1;
        const nextBinding = candidates[candidateIndex]!;
        if (
          hasFailedCandidateSignature(failedSignatures, nextBinding.candidate) &&
          deps.routing.isRouteCooling(nextBinding.candidate)
        ) {
          continue;
        }
        nextSlot = createSlot(nextBinding);
        initialOpenAttempt = 1;
        break;
      }
      if (!nextSlot) throw details.error;
      activeSlot = nextSlot;
    }
  }

  // Self-healing async iterable wrapper over `fullStream`: catches immediate HTTP 400
  // body-field rejections and pre-output route failures (billing/auth/quota/network) before
  // any text or tool step is surfaced, strips unfit fields, transparently fails over to the
  // next candidate, feeds channel-isolated reasoning/text/tool-input deltas into the
  // zero-regex DegenerateStreamDetector, persists each completed step's `model_usage`
  // immediately on `'finish-step'` (deduplicated with `finalize()`), and yields only
  // sanitized `text-delta` chunks (buffering split UTF-16 surrogates).
  const streamUsageScope = deriveUsageScope(req, layer);
  let persistedStepCount = 0;
  let persistedCostUsd = 0;
  let persistedThinkingTokens = 0;

  const selfHealingTextStream: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => {
      let emittedAny = false;
      let retriedOn400 = false;
      let flushedRemainder = false;
      let sameRouteAttempt = 1;
      let innerIter = activeResult.fullStream[Symbol.asyncIterator]();
      let streamProjector = createStreamProjector();
      let streamRepetitionDetector = createDegenerateStreamDetector();
      let stepStartedAtMs = startedAt;
      let stepTextBuffer = '';

      const resetStreamState = (result: OpenedStream): void => {
        innerIter = result.fullStream[Symbol.asyncIterator]();
        streamProjector = createStreamProjector();
        streamRepetitionDetector = createDegenerateStreamDetector();
        stepStartedAtMs = performance.now();
        stepTextBuffer = '';
        flushedRemainder = false;
      };

      const checkStreamDegeneracy = (channel: string, delta: string): void => {
        if (delta.length === 0) return;
        const hit = streamRepetitionDetector.push(channel, delta);
        if (!hit) return;
        const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
        const degenerateErr = buildAndRecordDegenerateStreamError({
          db: deps.db,
          hit,
          elapsedMs,
          attempt: activeSlot.getAttempt(),
          candidate: activeSlot.candidate,
          req,
          layer,
        });
        activeSlot.abortActive(degenerateErr);
        throw degenerateErr;
      };

      const advanceCandidate = async (): Promise<boolean> => {
        if (innerIter.return) {
          try {
            await innerIter.return();
          } catch {
            // ignore cleanup errors from the failed stream
          }
        }
        while (candidateIndex + 1 < candidates.length) {
          if (req.abortSignal?.aborted) return false;
          candidateIndex += 1;
          const nextBinding = candidates[candidateIndex]!;
          if (
            hasFailedCandidateSignature(failedSignatures, nextBinding.candidate) &&
            deps.routing.isRouteCooling(nextBinding.candidate)
          ) {
            continue;
          }
          const nextSlot = createSlot(nextBinding);
          for (let openAttempt = 1; openAttempt <= deps.maxAttemptsPerRoute; openAttempt += 1) {
            try {
              activeResult = await nextSlot.open(nextSlot.stripFields);
              activeSlot = nextSlot;
              resetStreamState(activeResult);
              retriedOn400 = false;
              sawStepActivity = false;
              sameRouteAttempt = 1;
              return true;
            } catch (openErr) {
              const openDetails = classifyErrorDetails(openErr, req.traceId);
              if (req.abortSignal?.aborted) throw openDetails.error;
              recordFailure(nextSlot.candidate, openDetails);
              const retryNextOpen =
                openDetails.error.retryable &&
                openDetails.errorClass !== 'auth' &&
                openDetails.errorClass !== 'billing' &&
                openDetails.errorClass !== 'quota' &&
                openAttempt < deps.maxAttemptsPerRoute;
              if (retryNextOpen) {
                await sleepWithAbort(
                  deps.routing.computeRetryDelayMs(openAttempt, openDetails),
                  req.abortSignal,
                );
                continue;
              }
              break;
            }
          }
        }
        return false;
      };

      return {
        next: async () => {
          for (;;) {
            try {
              const step = await innerIter.next();
              if (step.done) {
                const slotError = activeSlot.getError();
                if (slotError !== null) {
                  throw slotError;
                }
                deps.routing.clearRouteCooldown(activeSlot.candidate);
                if (!flushedRemainder) {
                  flushedRemainder = true;
                  const tail = streamProjector.flush();
                  if (tail) {
                    return { value: tail, done: false };
                  }
                }
                return { value: undefined, done: true };
              }
              const part = step.value;
              switch (part.type) {
                case 'start-step': {
                  stepStartedAtMs = performance.now();
                  stepTextBuffer = '';
                  streamRepetitionDetector.resetStep();
                  continue;
                }
                case 'reasoning-delta': {
                  deps.routing.clearRouteCooldown(activeSlot.candidate);
                  checkStreamDegeneracy('reasoning', part.text);
                  continue;
                }
                case 'text-delta': {
                  deps.routing.clearRouteCooldown(activeSlot.candidate);
                  const rawDelta = part.text ?? '';
                  if (rawDelta.length > 0) {
                    stepTextBuffer += rawDelta;
                    checkStreamDegeneracy('text', rawDelta);
                  }
                  const sanitizedDelta = streamProjector.push(rawDelta);
                  if (!sanitizedDelta) {
                    continue;
                  }
                  emittedAny = true;
                  return { value: sanitizedDelta, done: false };
                }
                case 'tool-input-start': {
                  deps.routing.clearRouteCooldown(activeSlot.candidate);
                  streamRepetitionDetector.resetChannel(`toolInput:${part.id}`);
                  continue;
                }
                case 'tool-input-delta': {
                  deps.routing.clearRouteCooldown(activeSlot.candidate);
                  checkStreamDegeneracy(`toolInput:${part.id}`, part.delta);
                  continue;
                }
                case 'tool-input-end': {
                  streamRepetitionDetector.resetChannel(`toolInput:${part.id}`);
                  continue;
                }
                case 'tool-call': {
                  sawStepActivity = true;
                  continue;
                }
                case 'finish-step': {
                  const stepLatencyMs = Math.max(
                    1,
                    Math.round(performance.now() - stepStartedAtMs),
                  );
                  const stepTokens = normalizeUsage(part.usage);
                  const hasAnyStepTokens =
                    stepTokens.inputTokens > 0 ||
                    stepTokens.outputTokens > 0 ||
                    stepTokens.cacheReadTokens > 0 ||
                    stepTokens.cacheWriteTokens > 0;
                  const hasStepUsage =
                    hasAnyStepTokens ||
                    (part.finishReason !== 'error' && activeSlot.getError() === null);
                  if (hasStepUsage) {
                    const stepCostUsd = estimateCostUsd(activeSlot.candidate, {
                      ...stepTokens,
                      timestamp: new Date().toISOString(),
                    });
                    const stepThinkingTokens =
                      stepTokens.reasoningTokens > 0
                        ? stepTokens.reasoningTokens
                        : stepTextBuffer
                          ? extractThinkBlocks(stepTextBuffer).estimatedThinkingTokens
                          : 0;
                    const { cacheStatus, cacheBreakReason } =
                      deps.cacheTracker.computePrefixBreakAndStatus({
                        req,
                        candidate: activeSlot.candidate,
                        layer,
                        tokens: stepTokens,
                        toolsSha256,
                      });
                    deps.recordUsageRow({
                      runId: req.runId,
                      plane: req.plane,
                      layer,
                      usageScope: streamUsageScope,
                      provider: activeSlot.candidate.provider,
                      model: activeSlot.candidate.modelId,
                      inputTokens: stepTokens.inputTokens,
                      outputTokens: stepTokens.outputTokens,
                      cacheReadTokens: stepTokens.cacheReadTokens,
                      cacheWriteTokens: stepTokens.cacheWriteTokens,
                      thinkingTokens: stepThinkingTokens,
                      cacheStatus,
                      cacheBreakReason,
                      reasoningEffort: activeSlot.candidate.reasoningEffort ?? 'default',
                      latencyMs: stepLatencyMs,
                      costUsd: stepCostUsd,
                    });
                    persistedStepCount += 1;
                    persistedCostUsd += stepCostUsd;
                    persistedThinkingTokens += stepThinkingTokens;
                  }
                  stepTextBuffer = '';
                  stepStartedAtMs = performance.now();
                  streamRepetitionDetector.resetStep();
                  continue;
                }
                case 'error': {
                  throw part.error;
                }
                default:
                  continue;
              }
            } catch (err) {
              const details = classifyErrorDetails(err, req.traceId);
              if (req.abortSignal?.aborted) {
                throw details.error;
              }
              recordFailure(activeSlot.candidate, details);
              if (details.error.code === 'ERR_LLM_OUTPUT_BUDGET') {
                throw details.error;
              }
              if (details.error.code === 'ERR_LLM_DEGENERATE_STREAM') {
                // Never same-route-retry a degenerate looping stream, and never fail over once
                // visible text or a tool step has started. Before any visible output or step
                // activity, allow failing over to the next candidate route (matching generateText).
                if (!emittedAny && !sawStepActivity && (await advanceCandidate())) {
                  continue;
                }
                throw details.error;
              }
              if (details.reasoningReplayRejected) {
                if (
                  !emittedAny &&
                  !sawStepActivity &&
                  !retriedOn400 &&
                  activeSlot.repairReasoning()
                ) {
                  retriedOn400 = true;
                  try {
                    activeResult = await activeSlot.open(activeSlot.stripFields);
                    resetStreamState(activeResult);
                    continue;
                  } catch (retryErr) {
                    const retryDetails = classifyErrorDetails(retryErr, req.traceId);
                    if (req.abortSignal?.aborted) throw retryDetails.error;
                    recordFailure(activeSlot.candidate, retryDetails);
                    if (!emittedAny && !sawStepActivity && (await advanceCandidate())) {
                      continue;
                    }
                    throw retryDetails.error;
                  }
                }
                throw details.error;
              }
              if (
                !emittedAny &&
                !sawStepActivity &&
                !retriedOn400 &&
                details.error.httpStatus === 400 &&
                details.rejectedFieldHint
              ) {
                const hint = details.rejectedFieldHint;
                if (hint === 'reasoning_effort' && isUserConfiguredReasoning(activeSlot.binding)) {
                  throw buildUnsupportedReasoningEffortError({
                    binding: activeSlot.binding,
                    traceId: req.traceId,
                    cause: err,
                    upstreamMessage: details.error.message,
                  });
                }
                retriedOn400 = true;
                activeSlot.stripFields.add(hint);
                if (PERSISTABLE_UNFIT_FIELDS.has(hint)) {
                  deps.routing.persistUnfitField(activeSlot.candidate, hint);
                }
                try {
                  activeResult = await activeSlot.open(activeSlot.stripFields);
                  resetStreamState(activeResult);
                  continue;
                } catch (retryErr) {
                  const retryDetails = classifyErrorDetails(retryErr, req.traceId);
                  if (req.abortSignal?.aborted) throw retryDetails.error;
                  recordFailure(activeSlot.candidate, retryDetails);
                  if (!emittedAny && !sawStepActivity && (await advanceCandidate())) {
                    continue;
                  }
                  throw retryDetails.error;
                }
              }
              // A transient pre-output failure (rate limit, overload or timeout) retries the
              // same route with bounded backoff before failing over, matching generateText.
              // Never retry or fail over after visible text or a tool step has started, and
              // never same-route-retry runaway stream breakers (stream_max_duration/bytes).
              const transientRetryable =
                details.error.retryable &&
                !isRunawayStreamBreaker(details) &&
                details.errorClass !== 'auth' &&
                details.errorClass !== 'billing' &&
                details.errorClass !== 'quota';
              if (
                !emittedAny &&
                !sawStepActivity &&
                transientRetryable &&
                sameRouteAttempt < deps.maxAttemptsPerRoute
              ) {
                const retryDelayMs = deps.routing.computeRetryDelayMs(sameRouteAttempt, details);
                sameRouteAttempt += 1;
                await sleepWithAbort(retryDelayMs, req.abortSignal);
                try {
                  activeResult = await activeSlot.open(activeSlot.stripFields);
                  resetStreamState(activeResult);
                  continue;
                } catch (retryErr) {
                  const retryDetails = classifyErrorDetails(retryErr, req.traceId);
                  if (req.abortSignal?.aborted) throw retryDetails.error;
                  recordFailure(activeSlot.candidate, retryDetails);
                  if (!emittedAny && !sawStepActivity && (await advanceCandidate())) {
                    continue;
                  }
                  throw retryDetails.error;
                }
              }
              if (!emittedAny && !sawStepActivity && (await advanceCandidate())) {
                continue;
              }
              throw details.error;
            }
          }
        },
        return: async () => {
          if (innerIter.return) {
            await innerIter.return();
          }
          return { value: undefined, done: true };
        },
      };
    },
  };

  return {
    get provider() {
      return activeSlot.candidate.provider;
    },
    get model() {
      return activeSlot.candidate.modelId;
    },
    textStream: selfHealingTextStream,
    finalize: async () => {
      try {
        const [rawFinalText, usage, steps, rawResponseMessages] = await Promise.all([
          activeResult.text,
          activeResult.totalUsage,
          activeResult.steps,
          activeResult.responseMessages,
        ]);
        const responseMessages = completeMissingToolResults(
          (Array.isArray(rawResponseMessages) && rawResponseMessages.length > 0
            ? rawResponseMessages
            : steps.flatMap((step) => step.response?.messages ?? [])) as unknown as ModelMessage[],
        );
        // Structured direct-turn responses are one raw JSON envelope; content-level
        // projection runs after parsing on `reply_text` through llm/projection so control
        // markers inside the JSON string never corrupt the envelope before validation.
        const text =
          req.outputSchema !== undefined
            ? projectTransportText(rawFinalText, allowReplacement)
            : projectModelText(rawFinalText, { allowReplacementChar: allowReplacement });
        const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
        const tokens = normalizeUsage(usage);
        let costUsd: number;
        let thinkStats: number;
        if (persistedStepCount > 0 && persistedStepCount >= steps.length) {
          costUsd = Math.round(persistedCostUsd * 1_000_000) / 1_000_000;
          thinkStats = persistedThinkingTokens;
        } else {
          const unpersistedSteps = persistedStepCount > 0 ? steps.slice(persistedStepCount) : steps;
          const remainderTotalTokens =
            persistedStepCount > 0 && unpersistedSteps.length === 1
              ? normalizeUsage(unpersistedSteps[0]?.usage)
              : tokens;
          const usageRecord = recordStepUsages({
            cacheTracker: deps.cacheTracker,
            recordUsageRow: deps.recordUsageRow,
            req,
            candidate: activeSlot.candidate,
            layer,
            latencyMs,
            totalTokens: remainderTotalTokens,
            toolsSha256,
            steps: unpersistedSteps.map((step) => ({
              usage: step.usage,
              text: step.text,
            })),
          });
          costUsd = Math.round((persistedCostUsd + usageRecord.costUsd) * 1_000_000) / 1_000_000;
          thinkStats = persistedThinkingTokens + usageRecord.thinkingTokens;
        }

        deps.routing.clearRouteCooldown(activeSlot.candidate);
        return {
          text,
          provider: activeSlot.candidate.provider,
          model: activeSlot.candidate.modelId,
          inputTokens: tokens.inputTokens,
          outputTokens: tokens.outputTokens,
          cacheReadTokens: tokens.cacheReadTokens,
          cacheWriteTokens: tokens.cacheWriteTokens,
          reasoningTokens: thinkStats,
          costUsd,
          latencyMs,
          responseMessages,
        };
      } catch (err) {
        const details = classifyErrorDetails(err, req.traceId);
        if (!req.abortSignal?.aborted) {
          recordFailure(activeSlot.candidate, details);
        }
        throw details.error;
      }
    },
  };
}
